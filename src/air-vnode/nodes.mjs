/**
 * VNode/VElement/VText/VComment/VFragment 核心类。
 *
 * 关键设计：
 * - 脏通知走 ownerDocument 的入队口（见 document.mjs 的 _enqueueDirty），
 *   本文件只产出掩码并委托，不重复实现队列逻辑；
 * - id 索引由 document 维护，节点侧只在 setAttribute('id') / id setter 时
 *   通知 document 更新索引（见 _notifyIdChange）；
 * - className/classList、dataset、style 全部以 `_attrs` 为单一事实源：
 *   style 声明变更会回写 `_attrs['style']`（不反向重解析、不循环）；
 *   style 对象展开 box/overflow shorthand（margin/padding/inset/border 系/overflow，
 *   M664，见 style.mjs 头注），cssText 只含长手条目；
 * - value/checked 仅表单控件面（M664）：属性是 defaultValue/defaultChecked，
 *   属性 setter 置 _valueDirty/_checkedDirty 且不回写属性，setAttribute 仅在
 *   未脏时同步属性值到属性读；textarea 的 defaultValue 与未脏 value 即 textContent
 *   （defaultValue setter 写 textContent，未脏 setAttribute('value') 同步 textContent）；非表单元素
 *   value/checked 为 undefined；title/type/name 走 installGenericReflection；
 * - input 值净化 + 约束校验子集 + form 面（M689）：input.value 读侧按类型净化
 *   （number/range 浮点、color #rrggbb 小写、date 家族日历校验，见
 *   sanitizeInputValue）；valueAsNumber/valueAsDate/min/max/step 仅 input；
 *   willValidate/validity/validationMessage/checkValidity/reportValidity/
 *   setCustomValidity 仅 input/textarea/select/button（八位 flag 子集）；
 *   form 的 noValidate/checkValidity/reportValidity/reset/submit/
 *   requestSubmit 见 installFormSurface；listed 控件 .form 所有者见 formOwnerOf；
 *   M697：formElementsOf 按与 formOwnerOf 相同的所有者算法遍历整棵根树，
 *   外部 form="id" 关联控件因此进入 form.elements/checkValidity/reportValidity/
 *   reset/requestSubmit/length（不再只限后代）；
 *   M723：form.elements 为稳定身份实时集合（createLiveFormElements，镜像
 *   options 的 M697 形态）；namedItem 按 HTMLFormControlsCollection 规则 —
 *   唯一匹配返回元素本身、同名多于一个返回 RadioNodeList（value 派生当前
 *   选中/首个成员、length/index/item 实时、value setter 只选中匹配成员）；
 *   重复 id 的 form= 关联与 .form 一致取同树树序首个 <form>；
 *   HTMLOptionsCollection 补 add/remove 变异面（委托 select 的同名面）；
 *   week 净化接受 ISO 53 周年份的 W53；validity 为每控件稳定身份对象，
 *   flags 实时派生、valid 取反，setCustomValidity 只存串；
 * - data/meter/progress/output/select/option 面（M673）：data.value 字符串属性
 *   反射（无 _value 态）；meter/progress 数值反射含量规/进度钳制读（ReflectSetter
 *   写属性、getter 钳制，position=-1 未定）；output.value/defaultValue 由文本
 *   内容与覆盖串派生、type 恒 'output'；select/option 走选中性+脏模型
 *   （_selected/_selectedDirty，属性 selected 是默认选中态；细则见各 install
 *   函数头注与 audit/out/m673-air-vnode/report.md）；options/selectedOptions
 *   为每 select 一个稳定身份的实时集合（M697：DOM/选中态变更即时反映，
 *   见 createLiveOptionCollection）。
 *   `attributes` 暴露 Map<string,string> 视图（读取直通 `_attrs`，写入转发到
 *   setAttribute/removeAttribute，与 vnode-contract 一致）；
 * - HTML/SVG 命名空间在元素创建/解析时固定（`createElementNS`、SVG 解析上下文、
 *   `<svg>` 根），`createElement` 创建的未固定子树挂入固定 SVG 元素时整棵采用 SVG
 *   身份并规范化属性键；SVG 元素保留规范标签大小写与 camelCase 属性键，不随父节点变化；
 * - 通用 VElement 不暴露非标准 `.text` getter（文本语义只用 textContent/innerText；
 *   VText/VComment 用 data/nodeValue），避免被下游布局模块误判为文本节点；
 * - 跨文档移动节点时整棵子树 adopt 到新 ownerDocument 并从旧文档注销 id 索引；
 * - 几何经 document._layoutProvider（函数或 {getRect}/{query}/{getClientRects} 对象，
 *   及 M901 的 boxes/rects/layoutBoxes 表查表）读取，支持 left/top/right/bottom
 *   推导 width/height；getClientRects 返回带 item()/length 的数组式矩形列表
 *   （未挂 provider 时回退一个零矩形）；offset/client/scroll 尺寸整数化读回；
 * - WAAPI（M901）：element.animate(keyframes, options)/getAnimations() 见 waapi.mjs，
 *   document.getAnimations()/setAnimationClock()/tickAnimations() 见 document.mjs；
 * - img 反射 src/width/height/naturalWidth/naturalHeight/complete/alt，src 变更经
 *   document._imageLoader 解码（M559，契约见 installImageSurface 注释）并触发 load/error；
 *   canvas 反射 width/height（默认 300/150）并经 document._canvasBackend 委托 getContext/toDataURL；
 * - onclick/onload/onerror 等 on* 事件处理器 IDL 属性经 events.mjs 监听器表分发
 *   （与 addEventListener 同表按注册顺序交错，this=注册元素，置 null 移除）；
 * - 命名空间面（M599）：`namespaceURI`/`localName`/`prefix` 按创建时固定的
 *   SVG/HTML 身份派生（SVG -> SVG_NS + 规范标签本地名；HTML -> HTML_NS + 小写标签），
 *   `getAttributeNS`/`setAttributeNS`/`hasAttributeNS`/`removeAttributeNS` 是按
 *   qualified 名路由到同一属性表的别名（null/空 ns 与本地名一律走既有规范化，
 *   非空外来 ns 不降级、返回 null/false 不写表）；`document.createCDATASection`
 *   返回 nodeType 4 的 VCDataSection（data/nodeValue 与 VText 同形，序列化输出
 *   `<![CDATA[...]]>`，textContent 按文本计入、normalize 不合并）；
 * - `<template>` 的 `content` 是指向自身 `childNodes` 的 DocumentFragment 视图
 *   （含 ownerDocument）：`template.innerHTML =` 写入该视图，`template.content.*`
 *   查询/插入直达同一批子节点；模板为 inert 容器，`appendChild`/`insertBefore`/
 *   `removeChild`/`replaceChild`/`replaceChildren`/`append`/`prepend` 及
 *   `textContent` 写入都落到视图子节点而非模板本体（M614：remove/replace 委托视图）。
 *   文档/祖先作用域查询与 id 索引跳过 template 内容（query.mjs/document.mjs）；
 *   `innerHTML` 读在已接入时返回模板内容序列化；克隆深拷贝内容。
 * - `focus()`/`blur()` 只发不冒泡的 focus/blur 本体（M614 评估后保留）：
 *   air-input 桥已为其驱动的焦点合成 focusin/focusout 并明确约定外部
 *   `node.focus()/blur()` 不由桥合成对偶（bridge.mjs 焦点节 + M581 测试锁定），
 *   若 vnode 层再发对偶将与桥路径双发、破坏该契约；外部调用的冒泡对偶留待
 *   桥/vnode 协同任务（见 audit/out/undefined/report.md E3）。
 *   M842 例外：本体事件之外，`focus()`/`blur()` 在派发前同步本节点的
 *   `_pseudo` 焦点三态（`focus`/`focus-visible`/`focus-within` 祖先链，状态
 *   变化时入队 `DIRTY.PSEUDO_CLASS`），程序化聚焦无需等 air-input 桥往返即可
 *   被 style matching 与 doc-sync `pseudoStatesOf` 读到（如选中行 `.mi:focus`
 *   高亮）；前任焦点元素的三态在切焦时一并清除。桥的显式覆盖仍优先：其捕获
 *   观察/`reconcileFocusPseudo` 按模态 latch 可在本体派发期改写
 *   `focus-visible`，`setPseudoState` 同为同一写入口、不双写。
 * - 表格面（M856，落实 M823 table study）：HTMLTableCellElement（td/th）
 *   `colSpan`/`rowSpan` 为 unsigned-long 内容属性反射（缺失/非法/负数回退 1，
 *   `colspan=0`/`rowspan=0` 保留 0——布局层按 HTML span 规则展开，此层只反射；
 *   读数按 HTML 表模型上限钳制 colSpan<=1000、rowSpan<=65535，setter 非有限数
 *   忽略、负数钳 0、超上限钳上限后写回属性串）；`headers`/`scope`/`abbr` 为
 *   字符串属性反射（缺失 ''）；`cellIndex` 为只读派生（表格网格中跳过
 *   rowspan 占用列后的逻辑列位，无 <tr> 祖先时 -1）。
 *   HTMLTableElement 的 `caption`/`tHead`/`tFoot`（归属本表、树序首个匹配
 *   后代，无则 null；`caption` 可写：null 摘除现存 caption、caption 元素先
 *   摘旧再插为首子、其余值抛 TypeError）、`rows`/`tBodies`（稳定身份实时
 *   集合，树序派生；`tBodies` 只含真实 <tbody> 后代——裸 <tr> 的隐含 tbody
 *   不在此合成元素，见 installTableSurface 注）与 `deleteRow`/`insertRow`/
 *   `deleteCaption`/`createCaption`/`createTHead`/`createTFoot`/`createTBody`
 *   见 installTableSurface；HTMLTableRowElement 的 `rowIndex`/
 *   `sectionRowIndex`/`cells`（td/th 直接子实时集合）/`insertCell`/
 *   `deleteCell` 见 installTableRowSurface。表布局五属性
 *   table-layout/border-collapse/border-spacing/caption-side/empty-cells
 *   无同名元素 IDL（规范口径）：只经元素 `style` 长手面读写，其校验在
 *   inline-core-adapter.mjs（Rust inline_grammar.rs；M856 核对：5 个长手均已登记 grammar 且
 *   kebab<->camel 互转正确，captionSide 关键字集补齐至 CSS Tables 3 与
 *   field-mapper 同口径，见 test/air-vnode/m856-table.test.mjs 钉）。
 * - `<script>` 反射（M768）：src/type 字符串属性反射（缺失 ''），async/defer/
 *   noModule 布尔属性反射；脚本正在执行时 document.currentScript 返回该元素
 *   （执行栈与 enter/exit/with 契约见 document.mjs 头注，宿主求值包裹接线见
 *   audit/out/m768-air-vnode/report.md）。设置 src 只写属性、不触发加载
 *   （加载/求值归宿主，与既有 img 解码钩子分工一致）。
 * - radio 组互斥 + indeterminate（M798）：radio `checked` 置真（IDL setter 或
 *   未脏时 checked 内容属性路径）取消同名同表单组内其它 radio 的选中态；
 *   `indeterminate` IDL 仅 input（checkbox/radio 生效、其余恒 false），与
 *   query.mjs 的 `:indeterminate` 同口径。`tabIndex` IDL（M798）：tabindex
 *   内容属性整数优先，其次自然可聚焦元素 0、否则 -1，setter 写回属性串。
 *   `compareDocumentPosition`（M798）按 DOM 规范返回完整位掩码（同树前后位、
 *   祖先/后代、异树 DISCONNECTED|IMPLEMENTATION_SPECIFIC）。
 * - void 元素可经 DOM 挂载子节点（容错、与 Parsed void 相同）：`appendChild` 等不
 *   拒绝；但序列化改为保留可见子内容（`<br>x</br>`）而非静默丢弃，`outerHTML`/
 *   `innerHTML` 不再丢失刚插入的文本/元素子节点（M599 G11 文档化容错；
 *   静态 HTML 解析的 void 子内容仍由解析器规则决定）。
 */
import { DIRTY } from '../air-contracts/vnode-contract.mjs';
import {
  validateClassToken, parseClassList, classTokensMatch, datasetKeyToAttrKey, attrKeyToDatasetKey, canonicalAttrName, canonicalSvgTagName,
  ASCII_WHITESPACE_RE, isAncestorFieldsetDisabled, compareTreeOrder, tagUpperMatches,
} from './helpers.mjs';
import { createStyleDeclaration } from './style.mjs';
import { SVG_NS as _SVG_NS, HTML_NS as _HTML_NS } from './helpers.mjs';
import {
  addListener, removeListener, dispatchTo, VEvent, installEventHandlerProperties,
} from './events.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { serializeNode } from './serialize.mjs';
import { queryAll, queryOne, matchesElement, collectElements, collectMatchingElements, makeNodeList } from './query.mjs';
import { VAnimation } from './waapi.mjs';

export const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
export const RAWTEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);
export const RCDATA_TAGS = new Set(['textarea', 'title']);
export const VOID_ELEMENTS = VOID_TAGS;
export const RAWTEXT_ELEMENTS = RAWTEXT_TAGS;

let nextNodeId = 1;
export function _allocNodeId() { return nextNodeId++; }
export function _resetNodeIdCounterForTests() { nextNodeId = 1; }

let childListEpoch = 1;
function bumpChildListEpoch() {
  childListEpoch += 1;
}

/** 内部的树结构变更登记（父子双向）。所有公开 insert/remove 都走这里。 */
function linkChild(parent, child, index) {
  child.parentNode = parent;
  if (index === undefined || index === null || index >= parent.childNodes.length) {
    parent.childNodes.push(child);
  } else {
    parent.childNodes.splice(Math.max(0, index), 0, child);
  }
  bumpChildListEpoch();
}
function unlinkChild(parent, child) {
  const kids = parent.childNodes;
  const i = kids.indexOf(child);
  if (i >= 0) {
    if (i === kids.length - 1) kids.pop();
    else kids.splice(i, 1);
    bumpChildListEpoch();
  }
  child.parentNode = null;
}
function isAncestor(maybeAncestor, node) {
  let cur = node;
  while (cur) { if (cur === maybeAncestor) return true; cur = cur.parentNode; }
  return false;
}
function assertNodeArg(node, label) {
  if (!node || typeof node !== 'object' || typeof node.nodeType !== 'number' || !Array.isArray(node.childNodes)) {
    throw new TypeError(`${label} must be a VNode`);
  }
}
/** `<template>` 的内容视图：自身 childNodes 的单一来源（M599）。 */
function templateViewOf(node) {
  if (node && node.nodeType === 1 && node._tagLower === 'template') return node.content;
  return null;
}
function makeTextFor(contextNode, str) {
  const doc = contextNode ? contextNode.ownerDocument : null;
  if (doc && typeof doc.createTextNode === 'function') return doc.createTextNode(str);
  const t = new VText(str);
  if (doc) t.ownerDocument = doc;
  return t;
}
function normalizeNodeItems(contextNode, items) {
  const out = [];
  for (const item of items) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string') out.push(makeTextFor(contextNode, item));
    else if (item instanceof VCDataSection) out.push(item);
    else if (typeof item === 'object' && typeof item.nodeType === 'number') out.push(item);
    else out.push(makeTextFor(contextNode, String(item)));
  }
  return out;
}
/**
 * 多参数插入的预检：参数中任一节点若为目标父节点的祖先（含自身），按规范在
 * 任何变更前抛错，避免先摘除节点再失败留下半成品树。
 */
function assertInsertableNodes(nodes, parent) {
  for (const n of nodes) {
    if (isAncestor(n, parent)) throw new TypeError('cannot insert an ancestor into its own descendant');
  }
}
/**
 * 把参数列表依次 append 进临时 DocumentFragment（参数内部顺序即参数数组顺序，
 * appendChild 自带摘除与跨文档 adopt 副作用）；调用方在建片段前先算好不在参数
 * 列表中的 viable 兄弟作为插入参考点，片段再一次性插入（WHATWG DOM §4.2.8）。
 */
function buildNodeFragment(contextNode, nodes) {
  const frag = new VFragment();
  const doc = contextNode ? contextNode.ownerDocument : null;
  if (doc) frag.ownerDocument = doc;
  for (const n of nodes) frag.appendChild(n);
  return frag;
}
/** 跨文档插入：先让旧文档注销该子树（含 id 索引与旧脏队列记录），再整棵 adopt 到新文档。 */
function adoptForInsert(node, doc) {
  if (!doc || node.ownerDocument === doc) return;
  const oldDoc = node.ownerDocument;
  if (oldDoc && typeof oldDoc._unregisterSubtree === 'function') oldDoc._unregisterSubtree(node);
  if (oldDoc && typeof oldDoc._pruneDirtySubtree === 'function') oldDoc._pruneDirtySubtree(node);
  adoptInto(node, doc);
}

/** 父元素为固定命名空间元素时，子节点所处的解析上下文（foreignObject 子树回到 HTML）。 */
function svgChildContext(parent) {
  if (!parent || parent.nodeType !== 1) return false;
  return parent._svgNamespace === true && parent._tagLower !== 'foreignobject';
}

/** 挂载到固定命名空间父元素下时，为尚未固定命名空间的子树确定 SVG/HTML 身份并规范化属性键。 */
function adoptSubtreeNamespace(node, inSvg) {
  if (!node) return;
  if (node.nodeType === 1) {
    if (typeof node._adoptNamespace === 'function') node._adoptNamespace(inSvg);
    const childSvg = inSvg && node._tagLower !== 'foreignobject';
    for (const c of node.childNodes || []) adoptSubtreeNamespace(c, childSvg);
  } else {
    for (const c of node.childNodes || []) adoptSubtreeNamespace(c, inSvg);
  }
}

function toFinite(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function zeroRect() {
  return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };
}
function normalizeLayoutRect(r) {
  if (!r || typeof r !== 'object') return zeroRect();
  const rawLeft = toFinite(r.left);
  const rawTop = toFinite(r.top);
  const rawRight = toFinite(r.right);
  const rawBottom = toFinite(r.bottom);
  const rawX = toFinite(r.x);
  const rawY = toFinite(r.y);
  const rawW = toFinite(r.width) ?? toFinite(r.w);
  const rawH = toFinite(r.height) ?? toFinite(r.h);
  const width = rawW !== null ? rawW : (rawLeft !== null && rawRight !== null ? rawRight - rawLeft : 0);
  const height = rawH !== null ? rawH : (rawTop !== null && rawBottom !== null ? rawBottom - rawTop : 0);
  const left = rawLeft !== null ? rawLeft : (rawX !== null ? rawX : (rawRight !== null ? rawRight - width : 0));
  const top = rawTop !== null ? rawTop : (rawY !== null ? rawY : (rawBottom !== null ? rawBottom - height : 0));
  const x = rawX !== null ? rawX : left;
  const y = rawY !== null ? rawY : top;
  return {
    x, y, width, height,
    left, top,
    right: rawRight !== null ? rawRight : left + width,
    bottom: rawBottom !== null ? rawBottom : top + height,
  };
}

// ---- 几何/属性反射/事件处理器辅助 ----
const PROVIDER_RECT_LIST_METHODS = ['getClientRects', 'clientRects', 'getRects', 'rects'];
const MAX_UNSIGNED_LONG = 4294967295;

function readProviderRectList(provider, element) {
  if (!provider || (typeof provider !== 'object' && typeof provider !== 'function')) return null;
  for (const name of PROVIDER_RECT_LIST_METHODS) {
    if (typeof provider[name] !== 'function') continue;
    const hit = provider[name](element);
    if (hit === null || hit === undefined) return [];
    if (typeof hit !== 'object' && typeof hit !== 'function') return [];
    if (typeof hit.length === 'number') {
      const out = [];
      for (let i = 0; i < hit.length; i++) {
        let rect = hit[i];
        if ((rect === undefined || rect === null) && typeof hit.item === 'function') rect = hit.item(i);
        if (rect && typeof rect === 'object') out.push(rect);
      }
      return out;
    }
    if (typeof hit[Symbol.iterator] === 'function') {
      const out = [];
      for (const rect of hit) if (rect && typeof rect === 'object') out.push(rect);
      return out;
    }
    return [hit];
  }
  return null;
}

/** provider 盒表查表（M901）：provider.boxes/rects 为 Map（键元素或 nodeId）或
 *  普通对象（键 nodeId/节点引用串化）时返回对应矩形；无表或未命中返回 null。 */
function readProviderRectTable(provider, element) {
  for (const name of ['boxes', 'rects', 'layoutBoxes']) {
    const table = provider[name];
    if (!table || typeof table !== 'object') continue;
    if (typeof table.get === 'function') {
      const hit = table.get(element) ?? (element.nodeId !== undefined ? table.get(element.nodeId) : undefined);
      if (hit && typeof hit === 'object') return hit;
    } else {
      const hit = table[element.nodeId] ?? table[String(element.nodeId)];
      if (hit && typeof hit === 'object') return hit;
    }
  }
  return null;
}

// 几何读重入保护：doc._layoutProvider 可能在同步布局/刷新回调里再次触发节点几何读。
// 单层读路径原样直通 provider（宿主 provider 自己负责回放上一帧已发布盒，如 layout.mjs
// 的 flushing/boxes 快照），这里只按文档累计嵌套深度并用 finally 归零，把病态无限递归
// 收敛为有界 fail-fast Error，且 provider 抛错后不留下卡死的重入锁。
const MAX_LAYOUT_READ_DEPTH = 32;
const layoutReadStates = new WeakMap();

function beginLayoutRead(doc) {
  let state = layoutReadStates.get(doc);
  if (!state) {
    state = { depth: 0 };
    layoutReadStates.set(doc, state);
  }
  if (state.depth >= MAX_LAYOUT_READ_DEPTH) {
    const err = new Error(`layout read reentry depth exceeded (${MAX_LAYOUT_READ_DEPTH})`);
    err.name = 'LayoutReadReentryError';
    err.code = 'ERR_LAYOUT_READ_DEPTH_EXCEEDED';
    throw err;
  }
  state.depth += 1;
  return state;
}

function endLayoutRead(state) {
  state.depth -= 1;
}

function toUnsignedInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  return Math.min(Math.trunc(n), MAX_UNSIGNED_LONG);
}
function readUnsignedAttr(el, name, fallback) {
  const raw = el._attrs.get(name);
  if (raw === undefined || raw === null) return fallback;
  const m = /^\s*(\d+)/.exec(String(raw));
  if (!m) return fallback;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(n, MAX_UNSIGNED_LONG);
}
function writeUnsignedAttr(el, name, value) {
  el.setAttribute(name, String(toUnsignedInt(value, 0)));
}
function readHostDimension(el, key) {
  const n = Number(el[key]);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}
function writeHostDimension(el, key, value) {
  const n = Number(value);
  el[key] = Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/**
 * 图片解码结果归一化：{ image, width, height, src }。解码结果没有 image 句柄时以
 * 结果对象本身为句柄（与 air-platform decodeImage 的 normalizeDecoded 同口径）。
 */
function normalizeDecodedImage(src, decoded) {
  if (!decoded || typeof decoded !== 'object') return null;
  const width = Number(decoded.width !== undefined && decoded.width !== null
    ? decoded.width
    : (decoded.naturalWidth !== undefined && decoded.naturalWidth !== null ? decoded.naturalWidth : NaN));
  const height = Number(decoded.height !== undefined && decoded.height !== null
    ? decoded.height
    : (decoded.naturalHeight !== undefined && decoded.naturalHeight !== null ? decoded.naturalHeight : NaN));
  if (!Number.isFinite(width) || width < 0 || !Number.isFinite(height) || height < 0) return null;
  const image = decoded.image !== undefined && decoded.image !== null
    ? decoded.image
    : (decoded.source !== undefined && decoded.source !== null ? decoded.source : decoded);
  return { image, width: Math.trunc(width), height: Math.trunc(height), src };
}

/** loader 钩子契约：函数本身 / { load } / { decodeImage } 三种形状均可。 */
function invokeImageLoader(loader, src, img) {
  if (typeof loader === 'function') return loader(src, img);
  if (loader && typeof loader.load === 'function') return loader.load(src, img);
  if (loader && typeof loader.decodeImage === 'function') return loader.decodeImage(src);
  return undefined;
}

/**
 * img 反射：src（原样属性串）、width/height（无符号整数属性，默认 0）、
 * naturalWidth/naturalHeight（宿主可写内部值，默认 0）、complete（无 src 或 src 为空串时
 * 自动 true，否则取 _imgComplete 覆盖值，默认 false；src 变更时重置覆盖值）、alt。
 *
 * 图片加载（M559）：_setAttrRaw/_removeAttrRaw 在 src 变更时调用 _requestImageLoad。
 * 加载顺序：先查文档级已解码缓存 document._imageCache（含宿主经 setDecodedImage
 * 预填充的条目）——命中即直接完成并对本 img 触发 load，不需要 loader；未命中且
 * ownerDocument._imageLoader 就位时同步调用 loader.load(src, img)（或
 * loader.decodeImage(src) / loader 函数本身）解码；同一 src 的并发在途请求经文档级
 * 在途表 document._imageInflight 去重共享（第二个 img 或同 src 重置只挂接同一
 * promise，不重复调用 loader）。loader 返回或 resolve `{ image?, width, height }`
 * 后写入 _naturalWidth/_naturalHeight、置 _imgComplete=true、把归一化结果存入
 * _decodedImage 与文档级缓存（供 document.getDecodedImage(src) /
 * getDecodedImageFor(img) 供 assembly resourceMap），随后 dispatch 'load' 事件并标脏；
 * loader 抛错/拒绝或结果非法时清在途登记、置 _imgComplete=true（WHATWG HTML img
 * `complete` getter：请求失败的 broken image 同样 complete===true、naturalWidth===0，
 * complete===false 仅在加载中或无 src 时）并 dispatch 'error' 事件（事件对象带
 * `error` 字段），且不保留「已加载」标记——之后同 src 再次赋值会真正重试。无 loader 且无缓存命中时仅重置未完成态、不触发事件（既有无-loader
 * 行为），之后的同 src 赋值同样可重试。src 为空串时清空自然尺寸、已解码图与
 * 已加载/在途标记，complete=true、不触发事件。挂牌防护：每次请求递增 _imgLoadSeq，
 * 过期结果（期间 src 已变）静默丢弃。解析期（innerHTML、buildDocumentFromHtml）
 * 在节点挂载前 ownerDocument 已就位时同样会触发加载（与浏览器对 DOM 中 img 的
 * 行为一致）；挂载到不同文档后 src 不变不重解码。
 */
function requestImageLoad(el) {
  const src = el._attrs.get('src');
  el._naturalWidth = 0;
  el._naturalHeight = 0;
  el._decodedImage = null;
  el._imgPendingSrc = null;
  if (src === undefined || src === '') {
    el._imgComplete = undefined;
    el._imgLoadedOnce = false;
    el._imgLoadSeq = (el._imgLoadSeq || 0) + 1;
    return;
  }
  const seq = (el._imgLoadSeq = (el._imgLoadSeq || 0) + 1);
  el._imgComplete = false;
  const doc = el.ownerDocument;

  const finishLoad = (decoded) => {
    if (el._imgLoadSeq !== seq) return;
    const entry = normalizeDecodedImage(src, decoded);
    if (!entry) {
      finishError(new Error(`image loader returned an invalid decoded image for ${src}`));
      return;
    }
    el._naturalWidth = entry.width;
    el._naturalHeight = entry.height;
    el._decodedImage = entry;
    el._imgLoadedOnce = true;
    el._imgPendingSrc = null;
    if (doc) {
      if (!doc._imageCache || typeof doc._imageCache.set !== 'function') doc._imageCache = new Map();
      doc._imageCache.set(src, entry);
    }
    el._imgComplete = true;
    el._enqueueDirty(DIRTY.ATTR);
    el.dispatchEvent(new VEvent('load', { bubbles: false }));
  };
  const finishError = (err) => {
    if (el._imgLoadSeq !== seq) return;
    el._naturalWidth = 0;
    el._naturalHeight = 0;
    el._decodedImage = null;
    // WHATWG HTML img `complete`: a broken/unavailable image after a fetch
    // error reports complete === true with naturalWidth === 0 (complete is
    // false only while loading or when there is no src). Three.js
    // setTexture2D skips upload while complete === false, so a failed image
    // must settle complete or it is skipped forever. Retry dedup keys on
    // _imgLoadedOnce/_decodedImage below, so same-src re-set still retries.
    el._imgComplete = true;
    el._imgLoadedOnce = false;
    el._imgPendingSrc = null;
    el._enqueueDirty(DIRTY.ATTR);
    const event = new VEvent('error', { bubbles: false });
    event.error = err;
    el.dispatchEvent(event);
  };

  // Document-level cache hit (also covers setDecodedImage pre-seeding): reuse
  // without invoking the loader, but still complete + fire load for this img.
  // Checked before the loader so a pre-seeded cache works with no loader installed.
  if (doc && doc._imageCache && typeof doc._imageCache.get === 'function' && doc._imageCache.has(src)) {
    const cached = doc._imageCache.get(src);
    el._naturalWidth = cached.width;
    el._naturalHeight = cached.height;
    el._decodedImage = cached;
    el._imgLoadedOnce = true;
    el._imgComplete = true;
    el._enqueueDirty(DIRTY.ATTR);
    el.dispatchEvent(new VEvent('load', { bubbles: false }));
    return;
  }

  const loader = doc ? doc._imageLoader : null;
  if (!loader) return;

  // In-flight dedup: a second img (or a same-src re-set) for a load already in
  // progress shares the one pending promise instead of invoking the loader
  // again or hanging incomplete forever.
  if (doc && doc._imageInflight && typeof doc._imageInflight.get === 'function' && doc._imageInflight.has(src)) {
    const shared = doc._imageInflight.get(src);
    el._imgPendingSrc = src;
    shared.then(
      (decoded) => finishLoad(decoded),
      (err) => finishError(err instanceof Error ? err : new Error(String(err))),
    );
    return;
  }

  let result;
  try {
    result = invokeImageLoader(loader, src, el);
  } catch (err) {
    finishError(err);
    return;
  }
  if (result && typeof result.then === 'function') {
    // Register the in-flight load BEFORE attaching handlers so a second img
    // with the same src (possibly set synchronously right after this one)
    // joins this promise. The entry is removed on settle so failures retry.
    if (doc) {
      if (!doc._imageInflight || typeof doc._imageInflight.set !== 'function') doc._imageInflight = new Map();
      doc._imageInflight.set(src, result);
      const cleanup = () => {
        if (doc._imageInflight && doc._imageInflight.get(src) === result) doc._imageInflight.delete(src);
      };
      result.then(cleanup, cleanup);
    }
    el._imgPendingSrc = src;
    result.then(
      (decoded) => finishLoad(decoded),
      (err) => finishError(err instanceof Error ? err : new Error(String(err))),
    );
  } else {
    finishLoad(result);
  }
}

function installImageSurface(el) {
  Object.defineProperties(el, {
    src: {
      configurable: true,
      enumerable: false,
      get() { const v = this._attrs.get('src'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('src', v == null ? '' : String(v)); },
    },
    width: {
      configurable: true,
      enumerable: false,
      get() { return readUnsignedAttr(this, 'width', 0); },
      set(v) { writeUnsignedAttr(this, 'width', v); },
    },
    height: {
      configurable: true,
      enumerable: false,
      get() { return readUnsignedAttr(this, 'height', 0); },
      set(v) { writeUnsignedAttr(this, 'height', v); },
    },
    naturalWidth: {
      configurable: true,
      enumerable: false,
      get() { return readHostDimension(this, '_naturalWidth'); },
      set(v) { writeHostDimension(this, '_naturalWidth', v); },
    },
    naturalHeight: {
      configurable: true,
      enumerable: false,
      get() { return readHostDimension(this, '_naturalHeight'); },
      set(v) { writeHostDimension(this, '_naturalHeight', v); },
    },
    complete: {
      configurable: true,
      enumerable: false,
      get() {
        if (this._imgComplete !== undefined) return Boolean(this._imgComplete);
        const src = this._attrs.get('src');
        return src === undefined || src === '';
      },
      set(v) { this._imgComplete = Boolean(v); },
    },
    alt: {
      configurable: true,
      enumerable: false,
      get() { const v = this._attrs.get('alt'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('alt', v == null ? '' : String(v)); },
    },
  });
}

/**
 * Canvas 后端钩子契约（供 air-canvas-host 等宿主注入）：
 *   backend = {
 *     getContext(canvasEl, kind, attrs) => context | null,
 *     toDataURL(canvasEl, type, quality) => string,
 *   }
 * - canvasEl 是 canvas VElement：width/height 反射无符号整数属性（默认 300/150），
 *   getAttribute('width'/'height') 返回原始属性字符串，ownerDocument 为所属 VirtualDocument；
 * - backend 经 VirtualDocument.setCanvasBackend(backend) 或构造 options.canvasBackend 注入，
 *   存放在 _canvasBackend（默认 null）；
 * - 未注入或 backend 未实现对应方法时回退：getContext 返回 null，toDataURL 返回 'data:,'
 *   （空画布数据 URL）；backend 返回 undefined 时按同样默认兜底，其余返回值原样透传。
 */

/**
 * 通用属性反射（M664）：title 反射到所有元素（属性缺失为 ''）；type 仅 input
 * （属性小写、缺失/非法关键字回退 'text'，setter 不校验写回原串属性）；
 * name 仅 input/textarea/button/select（属性缺失为 ''）。tabIndex 自 M798 起
 * 由 VElement 原型访问器提供（tabindex 属性优先、否则自然可聚焦 0/-1；SVG
 * 元素保持 undefined）。
 */
const INPUT_TYPE_KEYWORDS = new Set([
  'hidden', 'text', 'search', 'tel', 'url', 'email', 'password', 'date', 'month',
  'week', 'time', 'datetime-local', 'number', 'range', 'color', 'checkbox',
  'radio', 'file', 'submit', 'image', 'reset', 'button',
]);
/** input 有效 type（M689）：属性小写后命中关键字表才返回，否则 'text'（与 type getter 同口径）。 */
function inputEffectiveType(el) {
  const raw = el._attrs.get('type');
  const v = raw === undefined ? 'text' : String(raw).toLowerCase();
  return INPUT_TYPE_KEYWORDS.has(v) ? v : 'text';
}
/**
 * input 值净化（M689，HTML「value sanitization algorithm」子集）：
 * number/range 只留合法浮点串（HTML float 语法，含指数；非法 -> ''）；
 * color 只留小写 7 字符 #rrggbb（否则 '#000000'）；date/month/week/time/
 * datetime-local 只留格式合法且日历有效的串（否则 ''，闰年按格里历三除四百）；
 * 其余类型原样（text 等不裁前后空白——规范仅在 value parsing 生效时裁，vnode 不建模）。
 * 仅作用于 input.value 读写路径；defaultValue（内容属性）不净化。
 */
function sanitizeInputValue(el, raw) {
  const s = raw == null ? '' : String(raw);
  const type = inputEffectiveType(el);
  if (type === 'number' || type === 'range') return parseHtmlFloat(s) === null ? '' : s;
  if (type === 'color') return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : '#000000';
  if (type === 'date') return isValidDateString(s) ? s : '';
  if (type === 'month') return /^\d{4,}-(0[1-9]|1[0-2])$/.test(s) ? s : '';
  if (type === 'week') {
    // M723：W53 只在该 ISO 年份确有 53 周时合法（Jan 1 为周四，或闰年 Jan 1 为周三）。
    const m = /^(\d{4,})-W(0[1-9]|[1-4]\d|5[0-3])$/.exec(s);
    if (!m) return '';
    const week = Number(m[2]);
    if (week === 53 && !isoYearHas53Weeks(Number(m[1]))) return '';
    return s;
  }
  if (type === 'time') return isValidTimeString(s) ? s : '';
  if (type === 'datetime-local') {
    const t = s.indexOf('T');
    if (t < 0) return '';
    return isValidDateString(s.slice(0, t)) && isValidTimeString(s.slice(t + 1)) ? s : '';
  }
  return s;
}
const DAYS_IN_MONTH_COMMON = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_IN_MONTH_LEAP = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
function isValidDateString(s) {
  const m = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = (leap ? DAYS_IN_MONTH_LEAP : DAYS_IN_MONTH_COMMON)[mo - 1];
  return d <= dim;
}
/** ISO 8601：年份有 53 个周当且仅当 Jan 1（weekday 周四），或闰年 Jan 1 为周三（M723 week 净化）。 */
function isoYearHas53Weeks(year) {
  const jan1 = new Date(Date.UTC(year, 0, 1)).getUTCDay(); // 0=Sun..6=Sat
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return jan1 === 4 || (leap && jan1 === 3);
}
function isValidTimeString(s) {
  const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(s);
  if (!m) return false;
  // M827：秒可为 60（闰秒，HTML valid time string 允许 60、且规范解析 60→59；
  // 浏览器 value 串保留原样——vnode 串口径保留 '60'，parseDateValueMs 计算时折 59）。
  return Number(m[1]) <= 23 && Number(m[2]) <= 59 && (m[3] === undefined || Number(m[3]) <= 60);
}
/** ISO 周日期 -> 该周周一（UTC 午夜毫秒）；非法返回 NaN（M827，week valueAsNumber/Date）。
 *  yearWeek: 'YYYY-Www'（调用方已净化保证周数合法）。算法：1 月 4 日必属该年 W01，
 *  回退到其所在周周一为 W01 周一，再加 (week-1)*7 天。 */
function isoWeekMondayMs(year, week) {
  const jan4 = Date.UTC(year, 0, 4);
  const dow = new Date(jan4).getUTCDay(); // 0=Sun
  const offsetToMonday = (dow + 6) % 7; // Mon=0
  return jan4 - offsetToMonday * 86400000 + (week - 1) * 7 * 86400000;
}
/** UTC 毫秒 -> ISO 周串 'YYYY-Www'（该日所属 ISO 周年/周次；M827 week valueAsDate setter）。 */
function isoWeekStringFromMs(ms) {
  const d = new Date(ms);
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = (thursday.getUTCDay() + 6) % 7; // Mon=0
  thursday.setUTCDate(thursday.getUTCDate() - dow + 3); // 本周周四（ISO 年归属）
  const isoYear = thursday.getUTCFullYear();
  const jan4 = Date.UTC(isoYear, 0, 4);
  const jan4Dow = (new Date(jan4).getUTCDay() + 6) % 7;
  const w01Monday = jan4 - jan4Dow * 86400000;
  const week = Math.floor((thursday.getTime() - 3 * 86400000 - w01Monday) / (7 * 86400000)) + 1;
  return `${String(isoYear).padStart(4, '0')}-W${String(week).padStart(2, '0')}`;
}
/** range 默认步进基准的浮点属性解析复用 readFloatAttr；min/max/step 属性反射在 installInputSurface。 */
function installGenericReflection(el) {
  Object.defineProperty(el, 'title', {
    configurable: true,
    enumerable: false,
    get() { const v = this._attrs.get('title'); return v === undefined ? '' : v; },
    set(v) { this.setAttribute('title', v == null ? '' : String(v)); },
  });
  // `<data>` value（M673）：字符串属性反射，缺失为 ''，setter 写回属性。
  if (el._tagLower === 'data') {
    Object.defineProperty(el, 'value', {
      configurable: true,
      enumerable: false,
      get() { const v = this._attrs.get('value'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('value', v == null ? '' : String(v)); },
    });
  }
  if (el._tagLower === 'input') {
    Object.defineProperty(el, 'type', {
      configurable: true,
      enumerable: false,
      get() {
        const raw = this._attrs.get('type');
        const v = raw === undefined ? 'text' : String(raw).toLowerCase();
        return INPUT_TYPE_KEYWORDS.has(v) ? v : 'text';
      },
      set(v) { this.setAttribute('type', v == null ? '' : String(v)); },
    });
  }
  if (el._tagLower === 'input' || el._tagLower === 'textarea'
    || el._tagLower === 'button' || el._tagLower === 'select') {
    Object.defineProperty(el, 'name', {
      configurable: true,
      enumerable: false,
      get() { const v = this._attrs.get('name'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('name', v == null ? '' : String(v)); },
    });
  }
  // M751 表单反射面（均按内容属性直读/直写，与既有 title/name 同口径；
  // 布尔属性缺失为 false；maxlength/minlength 为 signed long，-1 表示无限制；
  // 数字属性非法/缺失回退规范默认值）。
  const tag = el._tagLower;
  const defineStr = (prop, attr, fallback = '') => {
    Object.defineProperty(el, prop, {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get(attr); return v === undefined ? fallback : v; },
      set(v) { this.setAttribute(attr, v == null ? '' : String(v)); },
    });
  };
  const defineBool = (prop, attr) => {
    Object.defineProperty(el, prop, {
      configurable: true, enumerable: false,
      get() { return this._attrs.has(attr); },
      set(v) { if (Boolean(v)) this.setAttribute(attr, ''); else this.removeAttribute(attr); },
    });
  };
  const defineLong = (prop, attr, fallback) => {
    Object.defineProperty(el, prop, {
      configurable: true, enumerable: false,
      get() {
        const raw = this._attrs.get(attr);
        if (raw === undefined) return fallback;
        const n = parseHtmlFloatLikeInt(raw);
        return n === null ? fallback : n;
      },
      set(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new TypeError(`${prop} must be a finite number on <${el._tagLower}>`);
        this.setAttribute(attr, String(Math.trunc(n)));
      },
    });
  };
  if (tag === 'input' || tag === 'button') defineBool('autofocus', 'autofocus');
  if (tag === 'input' || tag === 'textarea') defineBool('readOnly', 'readonly');
  if (tag === 'input' || tag === 'textarea' || tag === 'select') defineBool('required', 'required');
  if (tag === 'input' || tag === 'textarea') {
    defineLong('maxLength', 'maxlength', -1);
    defineLong('minLength', 'minlength', -1);
  }
  if (tag === 'input') {
    // size 为 unsigned long，反射默认 20（规范 HTMLInputElement.size）。
    Object.defineProperty(el, 'size', {
      configurable: true, enumerable: false,
      get() { return readUnsignedAttr(this, 'size', 20); },
      set(v) { this.setAttribute('size', String(toUnsignedInt(v, 0))); },
    });
    defineStr('placeholder', 'placeholder');
    defineStr('alt', 'alt');
    defineStr('autocomplete', 'autocomplete');
    defineStr('pattern', 'pattern');
    defineStr('list', 'list');
    defineStr('accept', 'accept');
    defineStr('dirName', 'dirname');
    defineStr('src', 'src');
  }
  if (tag === 'textarea') {
    Object.defineProperty(el, 'rows', {
      configurable: true, enumerable: false,
      get() { return readUnsignedAttr(this, 'rows', 2); },
      set(v) { this.setAttribute('rows', String(toUnsignedInt(v, 0))); },
    });
    Object.defineProperty(el, 'cols', {
      configurable: true, enumerable: false,
      get() { return readUnsignedAttr(this, 'cols', 20); },
      set(v) { this.setAttribute('cols', String(toUnsignedInt(v, 0))); },
    });
    defineStr('placeholder', 'placeholder');
    defineStr('wrap', 'wrap', 'soft');
    defineStr('autocomplete', 'autocomplete');
    defineStr('dirName', 'dirname');
  }
  if (tag === 'button') {
    // button.type（M751）：枚举 IDL，缺失/非法回退 'submit'，合法值小写读回；
    // setter 非法值不写属性（枚举反射的规范容忍）。
    Object.defineProperty(el, 'type', {
      configurable: true, enumerable: false,
      get() {
        const v = (this._attrs.get('type') || 'submit').toLowerCase();
        return v === 'submit' || v === 'reset' || v === 'button' ? v : 'submit';
      },
      set(v) {
        const s = v == null ? '' : String(v).toLowerCase();
        if (s === 'submit' || s === 'reset' || s === 'button') this.setAttribute('type', s);
      },
    });
    defineStr('formAction', 'formaction');
    // formMethod/formEnctype/formTarget 读取规范化小写并回退默认（get/post、
    // application/x-www-form-urlencoded、_self）；setter 只认合法枚举外忽略近似：
    // 合法值写回小写，非法值按规范不写属性（枚举 setter 无效值被忽略）。
    Object.defineProperty(el, 'formMethod', {
      configurable: true, enumerable: false,
      get() {
        const v = (this._attrs.get('formmethod') || 'get').toLowerCase();
        return v === 'post' || v === 'dialog' ? v : 'get';
      },
      set(v) {
        const s = v == null ? '' : String(v).toLowerCase();
        if (s === 'get' || s === 'post' || s === 'dialog') this.setAttribute('formmethod', s);
      },
    });
    defineStr('formEnctype', 'formenctype', 'application/x-www-form-urlencoded');
    defineStr('formTarget', 'formtarget', '_self');
    defineBool('formNoValidate', 'formnovalidate');
    // button.value 走原型 value 存取（_value 脏模型），不在此重定义。
  }
  if (tag === 'form') {
    defineStr('action', 'action');
    defineStr('method', 'method');
    defineStr('enctype', 'enctype', 'application/x-www-form-urlencoded');
    defineStr('target', 'target', '_self');
    defineStr('acceptCharset', 'accept-charset');
    defineStr('autocomplete', 'autocomplete');
    defineStr('name', 'name');
    defineStr('rel', 'rel');
  }
  if (tag === 'label') {
    defineStr('htmlFor', 'for');
  }
  if (tag === 'optgroup') {
    defineStr('label', 'label');
  }
  if (tag === 'option') {
    // option.label/disabled 已有单一定义（label 在 installOptionSurface，
    // disabled 走原型访问器只反射自身内容属性），此处不重复定义以免遮蔽。
  }
  if (tag === 'fieldset') {
    defineStr('name', 'name');
  }
}

/**
 * HTML 数值反射（M673）：内容属性按 HTML「valid floating-point number」解析
 * （跳过 ASCII 空白后须整串匹配，含指数；非法/缺失回退）。IDL setter 按
 * WebIDL double 转换：Number(v)，NaN/Inf 抛 TypeError 不写属性；有限值
 * String(v) 写属性（ReflectSetter）。progress.max 例外：ReflectPositive
 * （>0 才写、<=0 忽略不动，默认读 1）。
 */
const HTML_FLOAT_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
function parseHtmlFloat(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  if (!HTML_FLOAT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
function toWebIDLDouble(el, prop, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`${prop} must be a finite number on <${el._tagLower}>`);
  return n;
}
function readFloatAttr(el, name, fallback) {
  const n = parseHtmlFloat(el._attrs.get(name));
  return n === null ? fallback : n;
}
function writeFloatAttr(el, name, value) {
  el.setAttribute(name, String(toWebIDLDouble(el, name, value)));
}
/** meter/progress 数值面（M673）：progress 只装 value/max/position；meter 装全套量规。
 *  meter 读数钳制：min<=max（_meterClamp）；value 钳 [min,max]；low/high 钳 [min,max]
 *  且配方 low<=high 不后钳时高侧最小 high' = min(high,max)；optimum 钳 [min,max]。
 *  progress：value 缺失读 0（indeterminate），present 时钳 [0,max]；position
 *  缺失 -1，否则 value/max。 */
/** meter max 读数（M673）：属性存在且合法时返回解析值；缺失/非法时回退
 *  max(1, min)（HTML 标准：无 max 取 min，两者皆无取 1）。 */
function readMeterMax(el) {
  const n = parseHtmlFloat(el._attrs.get('max'));
  if (n !== null) return n;
  return Math.max(1, readFloatAttr(el, 'min', 0));
}
function meterClampRange(el) {
  const min = readFloatAttr(el, 'min', 0);
  let max = readMeterMax(el);
  if (max < min) max = min;
  return { min, max };
}
function installProgressSurface(el) {
  Object.defineProperties(el, {
    value: {
      configurable: true, enumerable: false,
      get() {
        const max = readFloatAttr(this, 'max', 1);
        if (this._attrs.get('value') === undefined) return 0;
        const v = readFloatAttr(this, 'value', 0);
        return Math.max(0, Math.min(max, v));
      },
      set(v) { writeFloatAttr(this, 'value', v); },
    },
    max: {
      configurable: true, enumerable: false,
      get() {
        const n = parseHtmlFloat(this._attrs.get('max'));
        return (n !== null && n > 0) ? n : 1;
      },
      set(v) {
        const n = toWebIDLDouble(this, 'max', v);
        if (n > 0) this.setAttribute('max', String(n));
      },
    },
    position: {
      configurable: true, enumerable: false,
      get() {
        if (this._attrs.get('value') === undefined) return -1;
        const max = this.max;
        const v = Math.max(0, Math.min(max, readFloatAttr(this, 'value', 0)));
        return v / max;
      },
      set() {},
    },
  });
}
function installMeterSurface(el) {
  Object.defineProperties(el, {
    value: {
      configurable: true, enumerable: false,
      get() {
        const { min, max } = meterClampRange(this);
        return Math.max(min, Math.min(max, readFloatAttr(this, 'value', 0)));
      },
      set(v) { writeFloatAttr(this, 'value', v); },
    },
    min: {
      configurable: true, enumerable: false,
      get() { return readFloatAttr(this, 'min', 0); },
      set(v) { writeFloatAttr(this, 'min', v); },
    },
    max: {
      configurable: true, enumerable: false,
      get() { return readMeterMax(this); },
      set(v) { writeFloatAttr(this, 'max', v); },
    },
    low: {
      configurable: true, enumerable: false,
      get() {
        const { min, max } = meterClampRange(this);
        return Math.max(min, Math.min(max, readFloatAttr(this, 'low', min)));
      },
      set(v) { writeFloatAttr(this, 'low', v); },
    },
    high: {
      configurable: true, enumerable: false,
      get() {
        const { min, max } = meterClampRange(this);
        const high2 = Math.max(min, Math.min(max, readFloatAttr(this, 'high', max)));
        const low2 = Math.max(min, Math.min(max, readFloatAttr(this, 'low', min)));
        return Math.max(low2, high2);
      },
      set(v) { writeFloatAttr(this, 'high', v); },
    },
    optimum: {
      configurable: true, enumerable: false,
      get() {
        const { min, max } = meterClampRange(this);
        return Math.max(min, Math.min(max, readFloatAttr(this, 'optimum', (min + max) / 2)));
      },
      set(v) { writeFloatAttr(this, 'optimum', v); },
    },
  });
}
/** output 面（M673）：value = _outputDefaultOverride ?? textContent；value setter
 *  先把当前 defaultValue 捕获到 override 再替换子文本为单个文本节点；
 *  defaultValue setter：override 为 null 时替换文本，否则写 override；
 *  type 恒 'output'；value 属性不参与。子文本变更不改写 override。 */
function installOutputSurface(el) {
  el._outputDefaultOverride = null;
  Object.defineProperties(el, {
    value: {
      configurable: true, enumerable: false,
      get() {
        return this._outputDefaultOverride !== null ? this._outputDefaultOverride : this.textContent;
      },
      set(v) {
        this._outputDefaultOverride = this.defaultValue;
        this.textContent = v == null ? '' : String(v);
      },
    },
    defaultValue: {
      configurable: true, enumerable: false,
      get() {
        return this._outputDefaultOverride !== null ? this._outputDefaultOverride : this.textContent;
      },
      set(v) {
        const s = v == null ? '' : String(v);
        if (this._outputDefaultOverride !== null) this._outputDefaultOverride = s;
        else this.textContent = s;
      },
    },
    type: {
      configurable: true, enumerable: false,
      get() { return 'output'; },
      set() {},
    },
  });
}
/** HTMLOptionElement 文本（M673）：收集后代以 text 计的前缀（跳过 script 元素
 *  与 SVG script、跳过注释），按 HTML 规则剔除首尾 ASCII 空白并将内部连续
 *  ASCII 空白压缩为单个空格。label 属性覆盖仅在 label IDL getter。 */
function optionTextContent(el) {
  let out = '';
  // 需递归：任意后代文本节点（元素子树内文本也计）。
  const walkAll = (node) => {
    for (const c of node.childNodes || []) {
      if (c.nodeType === 3 || c.nodeType === 4) out += c.data ?? '';
      else if (c.nodeType === 1) {
        const low = c._tagLower;
        if (low === 'script' || low === 'selectedcontent') continue;
        if (low === 'svg' || c._svgNamespace === true) {
          // SVG script 子树不计；其余 SVG 元素内文本仍计（近似 text content）。
          walkAll(c);
          continue;
        }
        walkAll(c);
      } else if (c.nodeType === 11) walkAll(c);
    }
  };
  walkAll(el);
  return out.replace(/^[\t\n\f\r ]+/, '').replace(/[\t\n\f\r ]+$/, '').replace(/[\t\n\f\r ]+/g, ' ');
}
/** option 的 ancestor select（行走 parentNode 链，跨光阴：遇 select 即止）。 */
function ancestorSelectOf(el) {
  let cur = el.parentNode;
  while (cur) {
    if (cur.nodeType === 1 && cur._tagLower === 'select') return cur;
    cur = cur.parentNode;
  }
  return null;
}
/** select 的 option 列表（M673）：树序遍历，跳过 select/datalist/hr/
 *  selectedcontent 子树与双层 optgroup 内的 option（单层 optgroup 内含）。 */
function selectOptionList(selectEl) {
  const out = [];
  const walk = (node, inOptgroup) => {
    for (const c of node.childNodes || []) {
      if (c.nodeType !== 1) { if (c.nodeType === 11) walk(c, inOptgroup); continue; }
      const low = c._tagLower;
      if (low === 'select' || low === 'datalist' || low === 'hr' || low === 'selectedcontent') continue;
      if (low === 'optgroup') {
        if (!inOptgroup) walk(c, true);
        continue;
      }
      if (low === 'option') out.push(c);
      else walk(c, inOptgroup);
    }
  };
  walk(selectEl, false);
  return out;
}
/** option 是否因 disabled 属性或祖先 disabled optgroup 而不可选（M673）。 */
function optionEffectivelyDisabled(opt) {
  if (opt._attrs.has('disabled')) return true;
  let cur = opt.parentNode;
  while (cur && !(cur.nodeType === 1 && cur._tagLower === 'select')) {
    if (cur.nodeType === 1 && cur._tagLower === 'optgroup' && cur._attrs.has('disabled')) return true;
    cur = cur.parentNode;
  }
  return false;
}
/** select 显示尺寸为 1（无 multiple 且 size 缺失/非法/<=1）（M673）。 */
function selectDisplaySizeOne(selectEl) {
  if (selectEl._attrs.has('multiple')) return false;
  const size = readSelectSize(selectEl);
  return size <= 1;
}
function readSelectSize(selectEl) {
  const raw = selectEl._attrs.get('size');
  if (raw === undefined) return 0;
  const n = parseHtmlFloatLikeInt(raw);
  return n === null ? 0 : n;
}
function parseHtmlFloatLikeInt(raw) {
  const s = String(raw).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
/**
 * 选中性设定算法（M673，HTML 标准 selectedness setting）：
 * multiple 时直接返回；否则多选只留树序最后一个；无选中且显示尺寸 1 时
 * 选中第一个非禁用 option。不改脏位（调用方负责按场景标记脏）。
 */
function runSelectSelectednessSetting(selectEl) {
  if (!selectEl || selectEl.nodeType !== 1 || selectEl._tagLower !== 'select') return;
  if (selectEl._attrs.has('multiple')) return;
  const opts = selectOptionList(selectEl);
  let lastSelected = null;
  let selectedCount = 0;
  for (const o of opts) {
    if (o._selected) { lastSelected = o; selectedCount++; }
  }
  if (selectedCount > 1) {
    for (const o of opts) o._selected = (o === lastSelected);
    return;
  }
  if (selectedCount === 1) return;
  if (!selectDisplaySizeOne(selectEl)) return;
  for (const o of opts) {
    if (!optionEffectivelyDisabled(o)) { o._selected = true; return; }
  }
}
/** option.selected=true 且有 ancestor select 非 multiple 时，取消其它全部选中（M673）。 */
function deselectOtherOptions(selectEl, keep) {
  for (const o of selectOptionList(selectEl)) {
    if (o !== keep) o._selected = false;
  }
}
/** option 基面（M673）：value（属性缺失回退文本）、text（HTML 文本）、
 *  label（属性缺失回退文本）、defaultSelected（selected 属性）、selected
 *  （选中性 + setter 脏位）、index（option 列表位置）、type 恒 'option'。 */
function installOptionSurface(el) {
  el._selected = false;
  el._selectedDirty = false;
  Object.defineProperties(el, {
    value: {
      configurable: true, enumerable: false,
      get() {
        const v = this._attrs.get('value');
        return v === undefined ? optionTextContent(this) : v;
      },
      set(v) { this.setAttribute('value', v == null ? '' : String(v)); },
    },
    text: {
      configurable: true, enumerable: false,
      get() { return optionTextContent(this); },
      set(v) { this.textContent = v == null ? '' : String(v); },
    },
    label: {
      configurable: true, enumerable: false,
      get() {
        const v = this._attrs.get('label');
        return v === undefined ? optionTextContent(this) : v;
      },
      set(v) { this.setAttribute('label', v == null ? '' : String(v)); },
    },
    defaultSelected: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('selected'); },
      set(v) {
        if (Boolean(v)) this.setAttribute('selected', '');
        else this.removeAttribute('selected');
      },
    },
    selected: {
      configurable: true, enumerable: false,
      get() { return this._selected === true; },
      set(v) {
        const want = Boolean(v);
        if (this._tagLower === 'option') {
          this._selected = want;
          this._selectedDirty = true;
          this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
          const sel = ancestorSelectOf(this);
          if (sel && !sel._attrs.has('multiple')) {
            if (want) deselectOtherOptions(sel, this);
            else runSelectSelectednessSetting(sel);
          }
        } else {
          this._selected = want;
          this._selectedDirty = true;
        }
      },
    },
    index: {
      configurable: true, enumerable: false,
      get() {
        const sel = ancestorSelectOf(this);
        if (!sel) return 0;
        const at = selectOptionList(sel).indexOf(this);
        return at < 0 ? 0 : at;
      },
      set() {},
    },
    type: {
      configurable: true, enumerable: false,
      get() { return 'option'; },
      set() {},
    },
  });
}
/** 实时 option 集合（M697）：options/selectedOptions 返回每个 select 稳定身份
 *  的 live 集合对象（与浏览器 HTMLOptionsCollection / HTMLCollection 一致：
 *  sel.options === sel.options），长度、索引、item/namedItem 与常用数组方法
 *  每次读取都基于当前树/选中态重新求值，因此 append/remove/optgroup 变化或
 *  option.selected / select.value 变化对已取得的引用立即可见。
 *  对象本身是数组形态（Array.isArray 为 true，兼容既有 [...options] 用法）。
 *  M723 补 HTMLOptionsCollection 变异面：options.add/remove 委托 select
 *  同名面（selectedOptions 只读、add/remove 与索引写均为忽略空操作）；
 *  options.length 写按规范转发 select.length setter（小于截断末尾、大于追加
 *  空 option）。 */
const LIVE_ARRAY_METHODS = [
  'at', 'concat', 'entries', 'every', 'filter', 'find', 'findIndex', 'findLast',
  'findLastIndex', 'flat', 'flatMap', 'forEach', 'includes', 'indexOf', 'join', 'keys',
  'lastIndexOf', 'map', 'reduce', 'reduceRight', 'slice', 'some', 'toLocaleString',
  'toReversed', 'toSorted', 'toSpliced', 'toString', 'values', 'with',
];
function createLiveOptionCollection(selectEl, selectedOnly) {
  const read = () => {
    const opts = selectOptionList(selectEl);
    return selectedOnly ? opts.filter((o) => o._selected) : opts;
  };
  const target = [];
  Object.defineProperty(target, 'item', {
    value: function item(index) {
      const list = read();
      const i = Math.trunc(Number(index));
      if (!Number.isFinite(i) || i < 0 || i >= list.length) return null;
      return list[i];
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(target, 'namedItem', {
    value: function namedItem(name) {
      const n = String(name);
      for (const el of read()) {
        if (el._attrs.get('id') === n || (el._attrs.get('name') ?? null) === n) return el;
      }
      return null;
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  // M723 HTMLOptionsCollection mutators: options.add/remove delegate to the
  // select surface (selectedOptions is a read-only view in browsers).
  Object.defineProperty(target, 'add', {
    value: selectedOnly
      ? function add() {}
      : function add(element, before) { return selectEl.add(element, before); },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(target, 'remove', {
    value: selectedOnly
      ? function remove() {}
      : function remove(index) {
          if (arguments.length === 0) {
            // HTMLOptionsCollection.remove() requires an index; a no-arg call
            // is a WebIDL TypeError in browsers — mirror as a throw.
            throw new TypeError('HTMLOptionsCollection.remove requires an index argument');
          }
          return selectEl.remove(index);
        },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  // M751 HTMLOptionsCollection.selectedIndex：转发 select.selectedIndex
  // （读为首个选中序号，无选中 -1；写同 select 语义）。selectedOptions 只读。
  Object.defineProperty(target, 'selectedIndex', {
    configurable: true, enumerable: false,
    get() { return selectedOnly ? undefined : selectEl.selectedIndex; },
    set(v) { if (!selectedOnly) selectEl.selectedIndex = v; },
  });
  for (const name of LIVE_ARRAY_METHODS) {
    const fn = Array.prototype[name];
    if (typeof fn !== 'function') continue;
    Object.defineProperty(target, name, {
      value: function liveArrayMethod(...args) { return fn.apply(read(), args); },
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  Object.defineProperty(target, Symbol.iterator, {
    value: function liveIterator() { return read()[Symbol.iterator](); },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const isIndexKey = (prop) => typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'length') return read().length;
      if (isIndexKey(prop)) return read()[Number(prop)];
      return Reflect.get(t, prop, t);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (isIndexKey(prop)) return Number(prop) < read().length;
      return Reflect.has(t, prop);
    },
    ownKeys(t) {
      const list = read();
      const keys = [];
      for (let i = 0; i < list.length; i++) keys.push(String(i));
      keys.push('length');
      return keys;
    },
    getOwnPropertyDescriptor(t, prop) {
      if (prop === 'length') {
        return { value: read().length, writable: true, enumerable: false, configurable: false };
      }
      if (isIndexKey(prop)) {
        const list = read();
        const i = Number(prop);
        return i < list.length ? { value: list[i], writable: false, enumerable: true, configurable: true } : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    set(t, prop, value) {
      if (prop === 'length') {
        // M723: HTMLOptionsCollection.length is writable and forwards to the
        // select.length setter (truncate / pad with empty options);
        // selectedOptions stays read-only.
        if (!selectedOnly) selectEl.length = value;
        return true;
      }
      if (isIndexKey(prop)) {
        if (selectedOnly) return true;
        // M751: HTMLOptionsCollection 索引赋值（规范 legacy indexed setter）：
        // 值为 option 元素时替换该位置（原 option 脱离父节点、新 option 按
        // selectOptionList 位置语义插入）；值为 null 按规范删除该位置？
        // 实证：options[i]=null 在浏览器中删除该 option？——WHATWG indexed
        // setter 规定 null 删除、元素则替换。非 option 元素抛 TypeError。
        // 越界（i>length）忽略（规范：大于长度的索引以空 option 填充？——
        // legacy 处理按「替换缺失位置」不填充，vnode 取忽略更安全）。
        const i = Number(prop);
        if (i < 0) return true;
        const list = selectOptionList(selectEl);
        if (value === null || value === undefined) {
          if (i >= list.length) return true;
          const victim = list[i];
          if (victim && victim.parentNode) victim.parentNode._detachChild(victim);
          return true;
        }
        if (!value || value.nodeType !== 1 || value._tagLower !== 'option') {
          throw new TypeError('HTMLOptionsCollection index assignment requires an option element or null');
        }
        if (i >= list.length) return true;
        const victim = list[i];
        if (victim === value) return true;
        const parent = victim.parentNode;
        // 插入新 option 到 victim 之前再摘除 victim（保持选区设定后运行）。
        if (parent) parent.insertBefore(value, victim);
        else selectEl.appendChild(value);
        if (victim.parentNode) victim.parentNode._detachChild(victim);
        runSelectSelectednessSetting(selectEl);
        return true;
      }
      return Reflect.set(t, prop, value);
    },
  });
}
/** select 基面（M673）：value 由首个选中 option 派生（无则 ''）；value setter
 *  取消全部选中并选中首个值匹配者（脏位）；selectedIndex 同理（-1 清空）；
 *  options/selectedOptions NodeList；length 镜像 options 数；multiple 布尔
 *  属性；size 正整数属性（setter 非正忽略）；type 由 multiple 派生；
 *  item(i)/namedItem(name) 风格走 NodeList 与自身方法（同 options）。 */
function installSelectSurface(el) {
  Object.defineProperties(el, {
    add: {
      configurable: true, enumerable: false, writable: true,
      value: function add(element, before) {
        const opt = element;
        if (!opt || opt.nodeType !== 1 || (opt._tagLower !== 'option' && opt._tagLower !== 'optgroup')) {
          throw new TypeError('select.add requires an option or optgroup element');
        }
        // before 为 option/optgroup 元素时插其前；缺省/null 追加末尾。
        // 规范 add 的 before 是 element 参数；这里只认 option/optgroup 节点，其余忽略当追加。
        let ref = null;
        if (before && before.nodeType === 1 && (before._tagLower === 'option' || before._tagLower === 'optgroup')) ref = before;
        if (ref) this.insertBefore(opt, ref);
        else this.appendChild(opt);
      },
    },
    remove: {
      configurable: true, enumerable: false, writable: true,
      value: function remove(index) {
        // 无参时走 ChildNode.remove() 从父节点摘除 select 本身（与其它元素一致）；
        // 带数值参时按 HTMLSelectElement.remove(index) 摘除第 index 个 option。
        if (arguments.length === 0) {
          if (this.parentNode) this.parentNode._detachChild(this);
          return undefined;
        }
        const opts = selectOptionList(this);
        const i = Math.trunc(Number(index));
        if (!Number.isFinite(i) || i < 0 || i >= opts.length) return undefined;
        const victim = opts[i];
        if (victim && victim.parentNode) victim.parentNode._detachChild(victim);
        return undefined;
      },
    },
    options: {
      configurable: true, enumerable: false,
      get() {
        if (!this._optionsCollection) this._optionsCollection = createLiveOptionCollection(this, false);
        return this._optionsCollection;
      },
      set() {},
    },
    selectedOptions: {
      configurable: true, enumerable: false,
      get() {
        if (!this._selectedOptionsCollection) this._selectedOptionsCollection = createLiveOptionCollection(this, true);
        return this._selectedOptionsCollection;
      },
      set() {},
    },
    length: {
      configurable: true, enumerable: false,
      get() { return selectOptionList(this).length; },
      set(v) {
        // select.length setter（M673）/HTMLOptionsCollection.length（M723）：
        // 规范要求 >100000 的值被忽略；小于现有长度时截断末尾，大于时
        // 追加空 option（上限亦为 100000，见下）。M723 R2 在此统一加守卫，
        // 避免 options.length=200000 经转发命中无界 pad 循环挂起。
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 100000) return;
        const want = Math.trunc(n);
        let opts = selectOptionList(this);
        if (want > opts.length) {
          for (let i = opts.length; i < want; i++) {
            const opt = this.ownerDocument && typeof this.ownerDocument.createElement === 'function'
              ? this.ownerDocument.createElement('option')
              : new VElement('option');
            this.appendChild(opt);
          }
        } else if (want < opts.length) {
          opts = selectOptionList(this);
          for (let i = opts.length - 1; i >= want; i--) {
            const victim = opts[i];
            if (victim && victim.parentNode) victim.parentNode._detachChild(victim);
          }
          runSelectSelectednessSetting(this);
        }
      },
    },
    selectedIndex: {
      configurable: true, enumerable: false,
      get() {
        const opts = selectOptionList(this);
        for (let i = 0; i < opts.length; i++) if (opts[i]._selected) return i;
        return -1;
      },
      set(v) {
        const opts = selectOptionList(this);
        for (const o of opts) o._selected = false;
        // WebIDL long：先截断；-1 或越界留空（selectedIndex=-1）。
        const idx = Math.trunc(Number(v));
        if (!Number.isFinite(idx)) return;
        if (idx >= 0 && idx < opts.length) {
          opts[idx]._selected = true;
          opts[idx]._selectedDirty = true;
          this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
        }
      },
    },
    value: {
      configurable: true, enumerable: false,
      get() {
        const opts = selectOptionList(this);
        for (const o of opts) {
          if (o._selected) {
            const v = o._attrs.get('value');
            return v === undefined ? optionTextContent(o) : v;
          }
        }
        return '';
      },
      set(v) {
        const want = v == null ? '' : String(v);
        const opts = selectOptionList(this);
        for (const o of opts) o._selected = false;
        for (const o of opts) {
          const ov = o._attrs.get('value');
          const oval = ov === undefined ? optionTextContent(o) : ov;
          if (oval === want) {
            o._selected = true;
            o._selectedDirty = true;
            break;
          }
        }
        this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
      },
    },
    multiple: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('multiple'); },
      set(v) {
        if (Boolean(v)) this.setAttribute('multiple', '');
        else {
          const had = this._attrs.has('multiple');
          this.removeAttribute('multiple');
          if (had) {
            // true->false：保留首个选中、取消其余，随后跑设定算法（M673）。
            const opts = selectOptionList(this);
            let seen = false;
            for (const o of opts) {
              if (o._selected) {
                if (seen) o._selected = false;
                seen = true;
              }
            }
            runSelectSelectednessSetting(this);
          }
        }
      },
    },
    size: {
      configurable: true, enumerable: false,
      get() { return readSelectSize(this); },
      set(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return;
        const t = Math.trunc(n);
        if (t <= 0) return;
        this.setAttribute('size', String(t));
      },
    },
    type: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('multiple') ? 'select-multiple' : 'select-one'; },
      set() {},
    },
    item: {
      configurable: true, enumerable: false, writable: true,
      value: function item(index) {
        const opts = selectOptionList(this);
        const i = Number(index);
        if (!Number.isInteger(i) || i < 0 || i >= opts.length) return null;
        return opts[i];
      },
    },
    namedItem: {
      configurable: true, enumerable: false, writable: true,
      value: function namedItem(name) {
        const n = String(name);
        for (const o of selectOptionList(this)) {
          if (o._attrs.get('id') === n || (o._attrs.get('name') ?? null) === n) return o;
        }
        return null;
      },
    },
  });
}

/**
 * input 扩展面（M689）：valueAsNumber/valueAsDate/min/max/step 属性反射 +
 * form 所有者 + 约束校验最小面。这些 IDL 仅 input 定义；select/textarea 的
 * checkValidity/validity 在 installValidationSurface；form 级在 installFormSurface。
 * valueAsNumber（M689，M827 补 week）：number/range/time 取 Number(value)（空串 NaN），
 * date/month/week/datetime-local 按 UTC 午夜毫秒（week 为该 ISO 周周一，time 按当日毫秒偏移）；
 * valueAsDate：date 家族取 Date(UTC 午夜)，其余 null。setter：有限数净化后写入
 * _value（number/range）；Date 写入 ISO 日期串（date/time/datetime-local/month/week 路径，M827），
 * 非法值静默忽略（与浏览器 valueAsDate setter 的容忍度对齐的子集）。
 * min/max/step：number/range/date 家族才有意义，统一按字符串属性反射
 * （缺失 ''），step 缺失时 number/range 读 '1' 其余 ''。range 的 valueAsNumber
 * 与 value getter 的钳制无关，仅解析已净化的 value 串。
 */
function parseDateValueMs(el, s) {
  const type = inputEffectiveType(el);
  if (type === 'date' && isValidDateString(s)) {
    const [y, mo, d] = s.split('-').map(Number);
    return Date.UTC(y, mo - 1, d);
  }
  if (type === 'month' && /^\d{4,}-\d{2}$/.test(s)) {
    const [y, mo] = s.split('-').map(Number);
    return Date.UTC(y, mo - 1, 1);
  }
  if (type === 'week') {
    const m = /^(\d{4,})-W(\d{2})$/.exec(s);
    if (m) return isoWeekMondayMs(Number(m[1]), Number(m[2]));
  }
  if (type === 'datetime-local') {
    const t = s.indexOf('T');
    if (t >= 0 && isValidDateString(s.slice(0, t)) && isValidTimeString(s.slice(t + 1))) {
      const [y, mo, d] = s.slice(0, t).split('-').map(Number);
      const tp = s.slice(t + 1).split(':');
      const sec = Math.min(Number(tp[2] || 0), 59); // 闰秒 60 折 59（M827）
      return Date.UTC(y, mo - 1, d, Number(tp[0]), Number(tp[1]), sec);
    }
  }
  if (type === 'time' && isValidTimeString(s)) {
    const tp = s.split(':');
    const sec = Math.min(Number(tp[2] || 0), 59); // 闰秒 60 折 59（M827）
    return ((Number(tp[0]) * 60 + Number(tp[1])) * 60 + sec) * 1000;
  }
  return NaN;
}
function installInputSurface(el) {
  Object.defineProperties(el, {
    valueAsNumber: {
      configurable: true, enumerable: false,
      get() {
        const type = inputEffectiveType(this);
        const v = this.value;
        if (type === 'number' || type === 'range') return v === '' ? NaN : Number(v);
        if (type === 'time') return parseDateValueMs(this, v);
        if (type === 'date' || type === 'month' || type === 'week' || type === 'datetime-local') {
          return parseDateValueMs(this, v);
        }
        return NaN;
      },
      set(v) {
        const type = inputEffectiveType(this);
        if (type !== 'number' && type !== 'range') return;
        const n = Number(v);
        if (!Number.isFinite(n)) { this.value = ''; return; }
        this.value = String(n);
      },
    },
    valueAsDate: {
      configurable: true, enumerable: false,
      get() {
        const type = inputEffectiveType(this);
        if (type !== 'date' && type !== 'month' && type !== 'week' && type !== 'datetime-local') return null;
        const ms = parseDateValueMs(this, this.value);
        if (!Number.isFinite(ms)) return null;
        // vnode 宿主无 Date 构造依赖问题：Date 为 JS 内建，与 DOM 全局无关。
        return new Date(ms);
      },
      set(v) {
        const type = inputEffectiveType(this);
        // M827：month/week 纳入 setter（此前静默 no-op），按 UTC 字段格式化。
        if (type !== 'date' && type !== 'time' && type !== 'datetime-local' && type !== 'month' && type !== 'week') return;
        if (!(v instanceof Date) || !Number.isFinite(v.getTime())) return;
        const p2 = (n) => String(n).padStart(2, '0');
        const datePart = `${String(v.getUTCFullYear()).padStart(4, '0')}-${p2(v.getUTCMonth() + 1)}-${p2(v.getUTCDate())}`;
        const timePart = `${p2(v.getUTCHours())}:${p2(v.getUTCMinutes())}:${p2(v.getUTCSeconds())}`;
        if (type === 'date') this.value = datePart;
        else if (type === 'time') this.value = timePart;
        else if (type === 'month') this.value = `${String(v.getUTCFullYear()).padStart(4, '0')}-${p2(v.getUTCMonth() + 1)}`;
        else if (type === 'week') this.value = isoWeekStringFromMs(v.getTime());
        else this.value = `${datePart}T${timePart}`;
      },
    },
    min: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('min'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('min', v == null ? '' : String(v)); },
    },
    max: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('max'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('max', v == null ? '' : String(v)); },
    },
    step: {
      configurable: true, enumerable: false,
      get() {
        const v = this._attrs.get('step');
        if (v !== undefined) return v;
        const t = inputEffectiveType(this);
        return (t === 'number' || t === 'range') ? '1' : '';
      },
      set(v) {
        if (v == null || String(v) === '') this.removeAttribute('step');
        else this.setAttribute('step', String(v));
      },
    },
  });
}
/**
 * radio 组的 checked 互斥（M798）：当 radio 控件 `checked` 置真（IDL setter 或
 * 内容属性 checked 路径）时，按 WHATWG「radio button group」取消同组其它
 * radio 的选中态。组 = 同一树（同一 rootOfNode）+ 同一表单所有者（formOwnerOf，
 * 含 form= id 关联）+ 同一非空 name；无 name / 无 owner（游离且无 form 关联）
 * 的 radio 不成组、互不干扰；checkbox 等非 radio 不参与。兄弟置假写
 * `_checked=false` 并标记 `_checkedDirty=true`（不回写 checked 属性，与 IDL
 * setter 语义一致），宿主脏位仅标 ATTR。仅在 `this` 确为 radio 且置真时走组扫描；
 * 扫描范围限于根内 radio input，按 formOwnerOf 逐个判定（300 量级表单仍为线性）。
 */
function enforceRadioGroupExclusivity(el) {
  if (!el || el._tagLower !== 'input' || inputEffectiveType(el) !== 'radio') return;
  const nameAttr = el._attrs.get('name');
  if (nameAttr === undefined || nameAttr === '') return;
  // M827：无表单所有者的 radio 同样成组——WHATWG radio button group 按
  // 「同一棵树（root node）+ 同一表单所有者（含 null）+ 同一 name」定义，
  // ownerless 组内互斥；游离节点（root 为自身）单独成组不影响其它树。
  const owner = formOwnerOf(el);
  const ownerKey = owner === undefined || owner === null ? null : owner;
  const root = rootOfNode(el);
  const visit = (node) => {
    for (const c of node.childNodes || []) {
      if (c.nodeType === 1) {
        if (c !== el && c._tagLower === 'input' && inputEffectiveType(c) === 'radio'
          && c._attrs.get('name') === nameAttr && (formOwnerOf(c) ?? null) === ownerKey) {
          if (c.checked) { c._checked = false; c._checkedDirty = true; c._enqueueDirty(DIRTY.ATTR); }
        }
        visit(c);
      } else if (c.nodeType === 11) visit(c);
    }
  };
  if (root) visit(root);
}

/** tabIndex 自然可聚焦判定（M798）：无 tabindex（或非法）时的默认 0 集。
 *  summary 仅同一 details 下的首个 summary 元素子集计入（HTML 标签性内容）。
 *  input[type=hidden] 排除；a/area 需 href；audio/video 需 controls；
 *  contenteditable 解析为 true 态计入（祖先继承经 helpers 同口径内联判定）。 */
function isNaturallyFocusable(el) {
  if (!el || el.nodeType !== 1 || el._svgNamespace === true) return false;
  const tag = el._tagLower;
  if (tag === 'a' || tag === 'area') return el._attrs.has('href');
  if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'iframe' || tag === 'object') return true;
  if (tag === 'input') return inputEffectiveType(el) !== 'hidden';
  if (tag === 'summary') {
    const p = el.parentNode;
    if (!p || p._tagLower !== 'details') return false;
    for (const c of p.childNodes || []) {
      if (c.nodeType === 1 && c._tagLower === 'summary') return c === el;
    }
    return false;
  }
  if (tag === 'audio' || tag === 'video') return el._attrs.has('controls');
  // contenteditable=true 继承链（含空串/true 关键字；false 祖先关闭）。
  let cur = el;
  while (cur && cur.nodeType === 1) {
    if (cur._attrs.has('contenteditable')) {
      const v = String(cur._attrs.get('contenteditable') ?? '').toLowerCase();
      if (v === '' || v === 'true') return true;
      if (v === 'false') return false;
    }
    cur = cur.parentNode;
  }
  return false;
}

/** 节点所在树的根（沿 parentNode 上溯；Document/Fragment/游离子树根）。 */
function rootOfNode(node) {
  let root = node;
  let guard = 0;
  while (root && root.parentNode && guard++ < 100000) root = root.parentNode;
  return root;
}
/** 同一树内 id -> 首个 <form>（先序首见优先），供 formOwnerOf/formElementsOf 共享一致语义。 */
function collectFormsById(root) {
  const map = new Map();
  if (!root) return map;
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (node.nodeType === 1 && node._tagLower === 'form') {
      const id = node._attrs.get('id');
      if (id !== undefined && id !== '' && !map.has(id)) map.set(id, node);
    }
    const kids = node.childNodes;
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i--) {
      const c = kids[i];
      if (c.nodeType === 1 || c.nodeType === 11) stack.push(c);
    }
  }
  return map;
}
/** 游离树的根若本身是 <form>，其 id 也参与 form= 关联查找（与 formElementsOf 一致）。 */
function rootFormWithId(root, id) {
  return root && root.nodeType === 1 && root._tagLower === 'form' && root._attrs.get('id') === id
    ? root
    : null;
}
/** form 所有者（M689/M697）：form= 内容属性按 id 精确匹配同树首个 <form>（含游离树根
 *  <form>；空串/未命中 -> null，不回退祖先）；无 form 属性时最近祖先 <form>；仅 listed
 *  控件（M649 表）有此面，其余元素 form 为 undefined。只读（setter 忽略）。 */
function formOwnerOf(el) {
  if (!el || el.nodeType !== 1 || !FORM_LISTED_TAGS.has(el._tagLower)) return undefined;
  const formAttr = el._attrs.get('form');
  if (formAttr !== undefined) {
    if (formAttr === '') return null;
    const root = rootOfNode(el);
    let found = rootFormWithId(root, formAttr);
    const walk = (node) => {
      if (found) return;
      for (const c of node.childNodes || []) {
        if (found) return;
        if (c.nodeType === 1) {
          if (c._tagLower === 'form' && c._attrs.get('id') === formAttr) { found = c; return; }
          walk(c);
        } else if (c.nodeType === 11) walk(c);
      }
    };
    if (!found && root) walk(root);
    return found;
  }
  let cur = el.parentNode;
  while (cur) {
    if (cur.nodeType === 1 && cur._tagLower === 'form') return cur;
    cur = cur.parentNode;
  }
  return null;
}
/**
 * 约束校验最小面（M689）：willValidate/validity/validationMessage/
 * checkValidity/reportValidity/setCustomValidity。
 * 仅 input/textarea/select/button 定义；其余元素这些面为 undefined。
 * willValidate：在候选范围内（非 disabled、非 readonly（input/textarea）、
 * 类型非 hidden/submit/reset/button/image（input））为 true。
 * validity 只建模 valueMissing/typeMismatch/tooShort/tooLong/patternMismatch/
 * rangeUnderflow/rangeOverflow/stepMismatch/badInput/customError 八位 flag
 * （其余位恒 false）；valid = 全 false。validationMessage：customError 时为
 * 自定义串，valueMissing -> 'value missing'，typeMismatch(email/url) ->
 * 'type mismatch'，其余违例 -> ''（本地化文案不在 vnode 层）。setter 的
 * setCustomValidity 只存串（'' 清除），不改 value。checkValidity 恒发
 * 不可取消 invalid 事件（bubbles=false, cancelable=false，spec）并返回 valid；
 * reportValidity 同 checkValidity（vnode 无 UI 报告通道）后亦返回 valid。
 * select 的 valueMissing：required && 无选中 option（或选中 option value 为 ''）。
 * 超出子集：rangeUnderflow 的 min 解析取浮点属性；其余类型/date 的范围比较不建模。
 */
const VALIDITY_FLAGS = ['valueMissing', 'typeMismatch', 'patternMismatch', 'tooLong', 'tooShort', 'rangeUnderflow', 'rangeOverflow', 'stepMismatch', 'badInput', 'customError'];
function isValidationCandidate(el) {
  const tag = el._tagLower;
  if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && tag !== 'button') return false;
  // M751: effective-disabled（含 fieldset 祖先继承，legend 豁免）barred from validation。
  // .disabled IDL 只反映自身属性，故此处显式并入祖先继承判定。
  if (el._attrs.has('disabled') || isAncestorFieldsetDisabled(el)) return false;
  if ((tag === 'input' || tag === 'textarea') && el._attrs.has('readonly')) return false;
  if (tag === 'input') {
    const t = inputEffectiveType(el);
    if (t === 'hidden' || t === 'submit' || t === 'reset' || t === 'button' || t === 'image') return false;
  }
  if (tag === 'button') {
    const t = (el._attrs.get('type') || 'submit').toLowerCase();
    if (t !== 'submit') return false;
  }
  return true;
}
function computeValidity(el) {
  const out = {
    valueMissing: false, typeMismatch: false, patternMismatch: false, tooLong: false, tooShort: false,
    rangeUnderflow: false, rangeOverflow: false, stepMismatch: false, badInput: false, customError: false,
  };
  const tag = el._tagLower;
  const custom = el._customValidity || '';
  if (custom !== '') out.customError = true;
  if (!isValidationCandidate(el)) { out.valid = !out.customError; return out; }
  const required = el._attrs.has('required');
  if (tag === 'select') {
    const opts = selectOptionList(el);
    const selected = opts.find((o) => o._selected);
    const val = selected ? (selected._attrs.get('value') ?? optionTextContent(selected)) : '';
    if (required && (selected === undefined || val === '')) out.valueMissing = true;
  } else if (tag === 'input' || tag === 'textarea') {
    const v = el.value === undefined ? '' : el.value;
    const type = tag === 'input' ? inputEffectiveType(el) : 'textarea';
    // M751 badInput：值净化把非空原始输入吞为 '' 的类型（number/range 与日期家族），
    // 且原始串非空时置 badInput（规范：user agent 无法把输入解析为值）。
    // 原始串来源与 value getter 同口径：_valueDirty 时 _value，否则内容属性 value，
    // 再回落到 _value（见 VElement.value getter）。空串不算 badInput。
    // 注意：setAttribute('value','abc') 在未脏时写 _value='abc'，故同口径可捕获。
    if (tag === 'input' && v === '') {
      const badType = type === 'number' || type === 'range' || type === 'date'
        || type === 'month' || type === 'week' || type === 'time' || type === 'datetime-local';
      if (badType) {
        let raw = '';
        if (el._valueDirty && el._value !== undefined) raw = el._value;
        else {
          const a = el._attrs.get('value');
          if (a !== undefined) raw = a;
          else if (el._value !== undefined) raw = el._value;
        }
        if (raw !== '' && raw !== null && raw !== undefined) out.badInput = true;
      }
    }
    if (required && v === '') out.valueMissing = true;
    if (v !== '') {
      if (type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) out.typeMismatch = true;
      if (type === 'url' && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\S+$/.test(v)) out.typeMismatch = true;
      const minl = parseHtmlFloatLikeInt(el._attrs.get('minlength') ?? '');
      const maxl = parseHtmlFloatLikeInt(el._attrs.get('maxlength') ?? '');
      if (minl !== null && minl > 0 && v.length < minl) out.tooShort = true;
      if (maxl !== null && maxl >= 0 && v.length > maxl) out.tooLong = true;
      const pat = el._attrs.get('pattern');
      if (pat) {
        // WHATWG HTML constraint validation contract: a pattern attribute whose
        // value is not a valid regular expression compiles to null and its
        // patternMismatch constraint does not apply (grammar return, not an error swallow).
        try { if (!(new RegExp(`^(?:${pat})$`)).test(v)) out.patternMismatch = true; } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
        }
      }
      if (type === 'number' || type === 'range') {
        const num = Number(v);
        const minN = parseHtmlFloat(el._attrs.get('min'));
        const maxN = parseHtmlFloat(el._attrs.get('max'));
        if (minN !== null && num < minN) out.rangeUnderflow = true;
        if (maxN !== null && num > maxN) out.rangeOverflow = true;
        const stepRaw = el._attrs.get('step');
        const stepN = stepRaw !== undefined && stepRaw !== 'any' ? parseHtmlFloat(stepRaw) : null;
        if (stepN !== null && stepN > 0) {
          const base = minN !== null ? minN : 0;
          const q = (num - base) / stepN;
          if (Math.abs(q - Math.round(q)) > 1e-9) out.stepMismatch = true;
        }
      }
    }
  }
  out.valid = VALIDITY_FLAGS.every((f) => !out[f]);
  return out;
}
/** ValidityState live view (M723): one stable object per control; every flag
 *  read re-derives from current state, `valid` is the negation of any flag.
 *  Writes are ignored (read-only in browsers). */
function createValidityState(control) {
  const state = {};
  for (const flag of VALIDITY_FLAGS) {
    Object.defineProperty(state, flag, {
      configurable: true, enumerable: true,
      get() { return computeValidity(control)[flag]; },
      set() {},
    });
  }
  Object.defineProperty(state, 'valid', {
    configurable: true, enumerable: true,
    get() { return computeValidity(control).valid; },
    set() {},
  });
  return state;
}
function installValidationSurface(el) {
  Object.defineProperties(el, {
    willValidate: {
      configurable: true, enumerable: false,
      get() { return isValidationCandidate(this); },
      set() {},
    },
    validity: {
      configurable: true, enumerable: false,
      get() {
        // M723: stable-identity live ValidityState — flags re-derive on each
        // read, so a held reference reflects later value/attribute changes.
        if (!this._validityState) this._validityState = createValidityState(this);
        return this._validityState;
      },
      set() {},
    },
    validationMessage: {
      configurable: true, enumerable: false,
      get() {
        const v = computeValidity(this);
        if (v.customError) return this._customValidity || '';
        if (v.valueMissing) return 'value missing';
        if (v.typeMismatch) return 'type mismatch';
        return '';
      },
      set() {},
    },
    checkValidity: {
      configurable: true, enumerable: false, writable: true,
      value: function checkValidity() {
        const v = computeValidity(this);
        if (!v.valid) this.dispatchEvent(new VEvent('invalid', { bubbles: false, cancelable: false }));
        return v.valid;
      },
    },
    reportValidity: {
      configurable: true, enumerable: false, writable: true,
      value: function reportValidity() {
        const v = computeValidity(this);
        if (!v.valid) this.dispatchEvent(new VEvent('invalid', { bubbles: false, cancelable: false }));
        return v.valid;
      },
    },
    setCustomValidity: {
      configurable: true, enumerable: false, writable: true,
      value: function setCustomValidity(msg) {
        this._customValidity = msg == null ? '' : String(msg);
      },
    },
  });
}
/**
 * form 面（M689）：noValidate 属性反射、checkValidity/reportValidity（任一 listed
 * 后代控件无效即 false；无效控件各发 invalid 后返回 false——顺序按 form.elements
 * 树序）、reset（先发 reset 事件 bubbles=true cancelable=true，被
 * preventDefault 则中止不恢复；未被取消才恢复各控件
 * defaultValue/checked/selectedness 并清脏/自定义校验；返回 !defaultPrevented
 * 仅供测试观测——spec reset() 不返回值）、submit/requestSubmit 按规范区分：
 * submit() 不发事件、跳过校验直接提交且返回 undefined；requestSubmit()
 * 先校验（novalidate 跳过），通过后才发 submit(bubbles,cancelable)。
 */
function installFormSurface(el) {
  Object.defineProperties(el, {
    noValidate: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('novalidate'); },
      set(v) { if (Boolean(v)) this.setAttribute('novalidate', ''); else this.removeAttribute('novalidate'); },
    },
    checkValidity: {
      configurable: true, enumerable: false, writable: true,
      value: function checkValidity() {
        let ok = true;
        for (const c of formElementsOf(this)) {
          if (c.checkValidity && !c.checkValidity()) ok = false;
        }
        return ok;
      },
    },
    reportValidity: {
      configurable: true, enumerable: false, writable: true,
      value: function reportValidity() {
        let ok = true;
        for (const c of formElementsOf(this)) {
          if (c.reportValidity && !c.reportValidity()) ok = false;
        }
        return ok;
      },
    },
    reset: {
      configurable: true, enumerable: false, writable: true,
      value: function reset() {
        // 规范顺序：先发起 reset 事件，preventDefault 可否决恢复。
        const ev = new VEvent('reset', { bubbles: true, cancelable: true });
        this.dispatchEvent(ev);
        if (ev.defaultPrevented) return false;
        for (const c of formElementsOf(this)) {
          const tag = c._tagLower;
          if (tag === 'input' || tag === 'button') {
            c._valueDirty = false; c._value = undefined;
            if (tag === 'input') { c._checkedDirty = false; c._checked = false; c._indeterminate = false; }
            c._customValidity = '';
          } else if (tag === 'textarea') {
            c._valueDirty = false; c._value = undefined; c._customValidity = '';
          } else if (tag === 'select') {
            c._customValidity = '';
            for (const o of selectOptionList(c)) { o._selectedDirty = false; o._selected = o._attrs.has('selected'); }
            runSelectSelectednessSetting(c);
          } else if (tag === 'output') {
            c._outputDefaultOverride = null;
          }
        }
        for (const c of formElementsOf(this)) c._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
        this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
        return true;
      },
    },
    submit: {
      configurable: true, enumerable: false, writable: true,
      value: function submit() {
        // 规范 submit() 不发 submit 事件、不校验，直接进入提交（vnode 无网络，
        // 仅占位返回 undefined）；发事件是 requestSubmit() 的职责。
        return undefined;
      },
    },
    requestSubmit: {
      configurable: true, enumerable: false, writable: true,
      value: function requestSubmit() {
        if (!this.noValidate && !this.checkValidity()) {
          // spec：存在无效控件时聚焦首个无效控件；vnode 只发 invalid（已在 checkValidity 内）。
          return false;
        }
        const ev = new VEvent('submit', { bubbles: true, cancelable: true });
        this.dispatchEvent(ev);
        return !ev.defaultPrevented;
      },
    },
  });
}

/**
 * script 反射（M768）：src/type 字符串内容属性反射（缺失 ''，setter 写回属性）；
 * async/defer/noModule 布尔反射（属性存在为 true）。仅 HTML `<script>` 定义
 * （SVG script 不装此面，见 document.mjs 的 currentScript 接受口径）；脚本
 * 执行期间的 document.currentScript 由宿主经 enter/exit/with 入栈，元素本身
 * 不做任何加载/求值。type 枚举合法性不在 vnode 层校验（宿主分类管线负责）。
 */
/**
 * 表格面（M856，落实 M823 table study）：
 * - installTableCellSurface（td/th，HTMLTableCellElement）：colSpan/rowSpan
 *   unsigned-long 反射（HTML 表模型上限 colSpan<=1000、rowSpan<=65535，
 *   colspan=0 保留 0 供布局层展开）；headers/scope/abbr 字符串反射；
 *   cellIndex 网格派生。仅 HTML 命名空间（<svg><td> 不装面，见 _tagLower
 *   同标签但 _svgNamespace 分支在每个 install 调用点隔离）。
 * - installTableSurface（table，HTMLTableElement）：caption/tHead/tFoot
 *   归属查询、rows/tBodies 稳定身份实时集合、deleteRow/insertRow/
 *   deleteCaption/createCaption/createTHead/createTFoot/createTBody。
 *   集合按树序从当前子树派生：rows = 本表名下全部 <tr>，归属行其最近
 *   table 祖先须为本元素（嵌套表互不串扰）；tBodies 只含真实 <tbody>
 *   后代。浏览器对裸 <tr> 归入隐含 tbody 并合成元素（解析期
 *   tbody 插入，M709 UA 默认亦无此步）：vnode 不合成隐含元素，
 *   `tBodies` 对裸 tr 表返回空集合（rows 仍含该 tr），与真实浏览器
 *   的隐含 tbody 可见性存在已披露差异；合成隐含 tbody 涉及解析期
 *   树整形，超出 M856 面（另立任务）。
 * - installTableRowSurface（tr，HTMLTableRowElement）：rowIndex（全表
 *   <tr> 树序位）、sectionRowIndex（同一 thead/tbody/tfoot 组内位；
 *   无组祖先时按隐含组=全表行序）、cells（td/th 直接子实时集合）、
 *   insertCell/deleteCell（逻辑下标，越界语义同规范化简——见下）。
 * insertRow(index)/insertCell(index)：index=-1 或 >= 长度时追加末尾，
 * 小于 0 的其它值钳 0 插首；index 非有限按追加处理（规范 WebIDL long
 * 溢出行为不建模）。新建元素经 ownerDocument.createElement（无文档
 * 时退化 new VElement）并按规范默认插入后可选置 textContent——此处
 * 只建空元素，调用方自填。
 * deleteRow(index)/deleteCell(index)：index=-1 删末行/末格（规范口径）；
 * 其余越界抛 RangeError（规范 IndexSizeError 的 vnode 同位映射）。
 */
const TABLE_CELL_TAGS = new Set(['td', 'th']);
const TABLE_SECTION_TAGS = new Set(['thead', 'tbody', 'tfoot']);
/** 逆序压入 node.childNodes 到显式栈（树序遍历零闭包/零临时数组）。 */
function pushChildNodesReversed(stack, node) {
  const kids = node.childNodes;
  if (!kids) return;
  for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
}
/** 本表名下 <tr> 的行序列表：树序遍历，跳过嵌套 <table> 子树。 */
function tableRowsOf(tableEl) {
  const out = [];
  const stack = [];
  pushChildNodesReversed(stack, tableEl);
  while (stack.length) {
    const c = stack.pop();
    if (c.nodeType !== 1) { if (c.nodeType === 11) pushChildNodesReversed(stack, c); continue; }
    const low = c._tagLower;
    if (low === 'table') continue;
    if (low === 'tr') out.push(c);
    pushChildNodesReversed(stack, c);
  }
  return out;
}
/** 最近祖先 <table>（跨段落祖先：遇 table 即止）。 */
function ancestorTableOf(el) {
  let cur = el ? el.parentNode : null;
  while (cur) {
    if (cur.nodeType === 1 && cur._tagLower === 'table') return cur;
    cur = cur.parentNode;
  }
  return null;
}
/** 最近祖先行组（thead/tbody/tfoot），未命中返回 null。 */
function ancestorSectionOf(el) {
  let cur = el ? el.parentNode : null;
  while (cur) {
    if (cur.nodeType === 1 && TABLE_SECTION_TAGS.has(cur._tagLower)) return cur;
    cur = cur.parentNode;
  }
  return null;
}
/** 本表名下指定标签的归属元素列表（树序，跳过嵌套表）。 */
function tableOwnedByTag(tableEl, tag) {
  const out = [];
  const stack = [];
  pushChildNodesReversed(stack, tableEl);
  while (stack.length) {
    const c = stack.pop();
    if (c.nodeType !== 1) { if (c.nodeType === 11) pushChildNodesReversed(stack, c); continue; }
    if (c._tagLower === 'table') continue;
    if (c._tagLower === tag) out.push(c);
    pushChildNodesReversed(stack, c);
  }
  return out;
}
/** tr 的 td/th 直接子列表（树序；不含嵌套表格单元格）。 */
function rowCellsOf(tr) {
  const out = [];
  const kids = tr.childNodes;
  if (!kids) return out;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.nodeType === 1 && TABLE_CELL_TAGS.has(c._tagLower)) out.push(c);
  }
  return out;
}
/** 单元格网格逻辑列位（cellIndex）：从所属 <tr> 起沿所属表行序向上
 *  推 rowspan 占用列，跳过被上方跨行单元格占用的列位。与
 *  HTMLTableCellElement.cellIndex 的表格模型口径一致（colspan 展开
 *  宽度计入、rowspan 占用 carried）。无 <tr> 祖先返回 -1。 */
function tableCellIndex(el) {
  let tr = el ? el.parentNode : null;
  while (tr && !(tr.nodeType === 1 && tr._tagLower === 'tr')) tr = tr.parentNode;
  if (!tr) return -1;
  const cells = rowCellsOf(tr);
  const at = cells.indexOf(el);
  if (at < 0) return -1;
  const table = ancestorTableOf(tr);
  if (!table) return at;
  const rows = tableRowsOf(table);
  const ri = rows.indexOf(tr);
  if (ri < 0) return at;
  // carried: 列 -> 剩余覆盖行数（>0 表示该列被上方 rowspan 占用）。
  const carried = new Map();
  for (let r = 0; r < ri; r++) {
    for (const col of carried.keys()) {
      const left = carried.get(col);
      if (left <= 1) carried.delete(col); else carried.set(col, left - 1);
    }
    let col = 0;
    const rowCells = rowCellsOf(rows[r]);
    for (let ci = 0; ci < rowCells.length; ci++) {
      const cell = rowCells[ci];
      while (carried.has(col)) col++;
      const cs = Math.max(1, cell.colSpan || 1);
      const rs = cell.rowSpan || 0;
      if (rs > 1) {
        for (let k = col; k < col + cs; k++) carried.set(k, rs - 1);
      } else if (rs === 0) {
        for (let k = col; k < col + cs; k++) carried.set(k, Infinity);
      }
      col += cs;
    }
  }
  let col = 0;
  for (let i = 0; i < at; i++) {
    while (carried.has(col)) col++;
    col += Math.max(1, cells[i].colSpan || 1);
  }
  while (carried.has(col)) col++;
  return col;
}
function readSpanAttr(el, attr, cap) {
  const raw = el._attrs.get(attr);
  if (raw === undefined) return 1;
  const s = String(raw).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  if (!/^\+?\d+$/.test(s)) return 1;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return 1;
  if (n === 0) return 0;
  return Math.min(n, cap);
}
function writeSpanAttr(el, attr, cap, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return;
  const t = Math.trunc(n);
  if (t < 0) { el.setAttribute(attr, '0'); return; }
  el.setAttribute(attr, String(Math.min(t, cap)));
}
function makeElementFor(el, tag) {
  const doc = el && el.ownerDocument;
  if (doc && typeof doc.createElement === 'function') return doc.createElement(tag);
  return new VElement(tag);
}
function installTableCellSurface(el) {
  Object.defineProperties(el, {
    colSpan: {
      configurable: true, enumerable: false,
      get() { return readSpanAttr(this, 'colspan', 1000); },
      set(v) { writeSpanAttr(this, 'colspan', 1000, v); },
    },
    rowSpan: {
      configurable: true, enumerable: false,
      get() { return readSpanAttr(this, 'rowspan', 65535); },
      set(v) { writeSpanAttr(this, 'rowspan', 65535, v); },
    },
    cellIndex: {
      configurable: true, enumerable: false,
      get() { return tableCellIndex(this); },
      set() {},
    },
    headers: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('headers'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('headers', v == null ? '' : String(v)); },
    },
    scope: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('scope'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('scope', v == null ? '' : String(v)); },
    },
    abbr: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('abbr'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('abbr', v == null ? '' : String(v)); },
    },
  });
}
function installTableSurface(el) {
  const firstOwned = (tag) => {
    const hit = tableOwnedByTag(el, tag);
    return hit.length ? hit[0] : null;
  };
  Object.defineProperties(el, {
    caption: {
      configurable: true, enumerable: false,
      get() { return firstOwned('caption'); },
      set(v) {
        if (v === null || v === undefined) {
          const cur = firstOwned('caption');
          if (cur && cur.parentNode) cur.parentNode._detachChild(cur);
          return;
        }
        if (!v || v.nodeType !== 1 || v._tagLower !== 'caption') {
          throw new TypeError('table.caption must be assigned a <caption> element or null');
        }
        const cur = firstOwned('caption');
        if (cur === v) return;
        if (cur && cur.parentNode) cur.parentNode._detachChild(cur);
        if (v.parentNode) v.parentNode._detachChild(v);
        el.insertBefore(v, el.childNodes[0] || null);
      },
    },
    tHead: {
      configurable: true, enumerable: false,
      get() { return firstOwned('thead'); },
      set() {},
    },
    tFoot: {
      configurable: true, enumerable: false,
      get() { return firstOwned('tfoot'); },
      set() {},
    },
    rows: {
      configurable: true, enumerable: false,
      get() {
        if (!this._tableRows) this._tableRows = makeLiveNodeList(() => tableRowsOf(this));
        return this._tableRows;
      },
      set() {},
    },
    tBodies: {
      configurable: true, enumerable: false,
      get() {
        if (!this._tableTBodies) this._tableTBodies = makeLiveNodeList(() => tableOwnedByTag(this, 'tbody'));
        return this._tableTBodies;
      },
      set() {},
    },
    deleteRow: {
      configurable: true, enumerable: false, writable: true,
      value: function deleteRow(index) {
        if (arguments.length === 0) throw new TypeError('HTMLTableElement.deleteRow requires an index argument');
        const rows = tableRowsOf(this);
        let i = Math.trunc(Number(index));
        if (Number.isFinite(i) && i === -1) i = rows.length - 1;
        if (!Number.isFinite(i) || i < 0 || i >= rows.length) {
          throw new RangeError(`HTMLTableElement.deleteRow index ${index} out of range`);
        }
        const row = rows[i];
        if (row.parentNode) row.parentNode._detachChild(row);
        return undefined;
      },
    },
    insertRow: {
      configurable: true, enumerable: false, writable: true,
      value: function insertRow(index) {
        const rows = tableRowsOf(this);
        let i;
        if (arguments.length === 0 || index === undefined || index === null) i = rows.length;
        else {
          const n = Number(index);
          i = !Number.isFinite(n) ? rows.length : Math.trunc(n);
        }
        const tr = makeElementFor(this, 'tr');
        if (i < 0) {
          // 规范：负数（除 -1 追加）钳 0 插首——-1 走追加分支。
          if (i === -1) { this.appendChild(tr); return tr; }
          i = 0;
        }
        if (i >= rows.length) { this.appendChild(tr); return tr; }
        const ref = rows[i];
        if (ref.parentNode) ref.parentNode.insertBefore(tr, ref);
        else this.appendChild(tr);
        return tr;
      },
    },
    deleteCaption: {
      configurable: true, enumerable: false, writable: true,
      value: function deleteCaption() {
        const cur = firstOwnedFor(this, 'caption');
        if (cur && cur.parentNode) cur.parentNode._detachChild(cur);
        return undefined;
      },
    },
    createCaption: {
      configurable: true, enumerable: false, writable: true,
      value: function createCaption() {
        const cur = firstOwnedFor(this, 'caption');
        if (cur) return cur;
        const cap = makeElementFor(this, 'caption');
        this.insertBefore(cap, this.childNodes[0] || null);
        return cap;
      },
    },
    createTHead: {
      configurable: true, enumerable: false, writable: true,
      value: function createTHead() {
        const cur = firstOwnedFor(this, 'thead');
        if (cur) return cur;
        const head = makeElementFor(this, 'thead');
        const idx = this.childNodes.findIndex((c) => c.nodeType === 1 && c._tagLower !== 'caption');
        this.insertBefore(head, idx >= 0 ? this.childNodes[idx] : null);
        return head;
      },
    },
    createTFoot: {
      configurable: true, enumerable: false, writable: true,
      value: function createTFoot() {
        const cur = firstOwnedFor(this, 'tfoot');
        if (cur) return cur;
        const foot = makeElementFor(this, 'tfoot');
        this.appendChild(foot);
        return foot;
      },
    },
    createTBody: {
      configurable: true, enumerable: false, writable: true,
      value: function createTBody() {
        const body = makeElementFor(this, 'tbody');
        const foot = firstOwnedFor(this, 'tfoot');
        if (foot && foot.parentNode === this) this.insertBefore(body, foot);
        else this.appendChild(body);
        return body;
      },
    },
  });
}
function firstOwnedFor(tableEl, tag) {
  const hit = tableOwnedByTag(tableEl, tag);
  return hit.length ? hit[0] : null;
}
/** 稳定身份实时集合（rows/tBodies/cells 共用，与 M697 options 同形态）：
 *  `table.rows === table.rows`，length/索引/item/namedItem 及常用数组方法
 *  每次读取都基于当前树重新求值。命名访问按 id/name（浏览器
 *  HTMLCollection.namedItem）。 */
function makeLiveNodeList(read) {
  const target = [];
  Object.defineProperty(target, 'item', {
    value: function item(index) {
      const list = read();
      const i = Math.trunc(Number(index));
      if (!Number.isFinite(i) || i < 0 || i >= list.length) return null;
      return list[i];
    },
    enumerable: false, configurable: true, writable: true,
  });
  Object.defineProperty(target, 'namedItem', {
    value: function namedItem(name) {
      const n = String(name);
      for (const node of read()) {
        if (node._attrs.get('id') === n || (node._attrs.get('name') ?? null) === n) return node;
      }
      return null;
    },
    enumerable: false, configurable: true, writable: true,
  });
  for (const name of ['at', 'concat', 'entries', 'every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flat', 'flatMap', 'forEach', 'includes', 'indexOf', 'join', 'keys', 'lastIndexOf', 'map', 'reduce', 'reduceRight', 'slice', 'some', 'toLocaleString', 'toReversed', 'toSorted', 'toSpliced', 'toString', 'values', 'with']) {
    const fn = Array.prototype[name];
    if (typeof fn !== 'function') continue;
    Object.defineProperty(target, name, {
      value: function liveArrayMethod(...args) { return fn.apply(read(), args); },
      enumerable: false, configurable: true, writable: true,
    });
  }
  Object.defineProperty(target, Symbol.iterator, {
    value: function liveIterator() { return read()[Symbol.iterator](); },
    enumerable: false, configurable: true, writable: true,
  });
  const isIndexKey = (prop) => typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'length') return read().length;
      if (isIndexKey(prop)) return read()[Number(prop)];
      return Reflect.get(t, prop, t);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (isIndexKey(prop)) return Number(prop) < read().length;
      return Reflect.has(t, prop);
    },
    ownKeys() {
      const list = read();
      const keys = [];
      for (let i = 0; i < list.length; i++) keys.push(String(i));
      keys.push('length');
      return keys;
    },
    getOwnPropertyDescriptor(t, prop) {
      if (prop === 'length') {
        return { value: read().length, writable: true, enumerable: false, configurable: false };
      }
      if (isIndexKey(prop)) {
        const list = read();
        const i = Number(prop);
        return i < list.length ? { value: list[i], writable: false, enumerable: true, configurable: true } : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    set(t, prop, value) {
      if (isIndexKey(prop)) return true;
      return Reflect.set(t, prop, value);
    },
  });
}
function installTableRowSurface(el) {
  Object.defineProperties(el, {
    rowIndex: {
      configurable: true, enumerable: false,
      get() {
        const table = ancestorTableOf(this);
        if (!table) return -1;
        return tableRowsOf(table).indexOf(this);
      },
      set() {},
    },
    sectionRowIndex: {
      configurable: true, enumerable: false,
      get() {
        const section = ancestorSectionOf(this);
        if (section) {
          let idx = -1; let n = -1;
          const walk = (node) => {
            for (const c of node.childNodes || []) {
              if (c.nodeType !== 1) { if (c.nodeType === 11) walk(c); continue; }
              if (c._tagLower === 'table' && c !== section) continue;
              if (c._tagLower === 'tr') { n++; if (c === this) idx = n; }
              walk(c);
            }
          };
          walk(section);
          return idx;
        }
        const table = ancestorTableOf(this);
        if (!table) return -1;
        return tableRowsOf(table).indexOf(this);
      },
      set() {},
    },
    cells: {
      configurable: true, enumerable: false,
      get() {
        if (!this._rowCells) this._rowCells = makeLiveNodeList(() => rowCellsOf(this));
        return this._rowCells;
      },
      set() {},
    },
    insertCell: {
      configurable: true, enumerable: false, writable: true,
      value: function insertCell(index) {
        const cells = rowCellsOf(this);
        let i;
        if (arguments.length === 0 || index === undefined || index === null) i = cells.length;
        else {
          const n = Number(index);
          i = !Number.isFinite(n) ? cells.length : Math.trunc(n);
        }
        const cell = makeElementFor(this, 'td');
        if (i < 0) {
          if (i === -1) { this.appendChild(cell); return cell; }
          i = 0;
        }
        if (i >= cells.length) { this.appendChild(cell); return cell; }
        const ref = cells[i];
        this.insertBefore(cell, ref);
        return cell;
      },
    },
    deleteCell: {
      configurable: true, enumerable: false, writable: true,
      value: function deleteCell(index) {
        if (arguments.length === 0) throw new TypeError('HTMLTableRowElement.deleteCell requires an index argument');
        const cells = rowCellsOf(this);
        let i = Math.trunc(Number(index));
        if (Number.isFinite(i) && i === -1) i = cells.length - 1;
        if (!Number.isFinite(i) || i < 0 || i >= cells.length) {
          throw new RangeError(`HTMLTableRowElement.deleteCell index ${index} out of range`);
        }
        const cell = cells[i];
        if (cell.parentNode) cell.parentNode._detachChild(cell);
        return undefined;
      },
    },
  });
}

function installScriptSurface(el) {
  Object.defineProperties(el, {
    src: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('src'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('src', v == null ? '' : String(v)); },
    },
    type: {
      configurable: true, enumerable: false,
      get() { const v = this._attrs.get('type'); return v === undefined ? '' : v; },
      set(v) { this.setAttribute('type', v == null ? '' : String(v)); },
    },
    async: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('async'); },
      set(v) { if (Boolean(v)) this.setAttribute('async', ''); else this.removeAttribute('async'); },
    },
    defer: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('defer'); },
      set(v) { if (Boolean(v)) this.setAttribute('defer', ''); else this.removeAttribute('defer'); },
    },
    noModule: {
      configurable: true, enumerable: false,
      get() { return this._attrs.has('nomodule'); },
      set(v) { if (Boolean(v)) this.setAttribute('nomodule', ''); else this.removeAttribute('nomodule'); },
    },
  });
}

/**
 * M990: after a canvas width/height attribute write (property setter, setAttribute,
 * _setAttrRaw, or removal back to the 300x150 default), notify the document-level
 * backing-size hook if one is wired (`doc._canvasSizeHook(el, 'width'|'height', value)`
 * with value = the unsigned attribute read-back). The hook is how boot syncs a
 * shared (webgl2-3d) virtual canvas to the native host canvas backing store — in
 * Chrome, `canvas.width = w` resizes the element's own drawing buffer, so Three.js
 * `renderer.setSize(w, h)` + `setPixelRatio(p)` writing the virtual attributes must
 * reach the native shared canvas. Canvas elements only; an absent hook is a no-op,
 * while hook exceptions propagate fail-closed (ADR-037, no fail-soft swallow).
 */
function notifyCanvasBackingSize(el, key) {
  if (!el || el._tagLower !== 'canvas') return;
  const doc = el.ownerDocument;
  const hook = doc ? doc._canvasSizeHook : null;
  if (typeof hook !== 'function') return;
  hook(el, key, readUnsignedAttr(el, key, key === 'width' ? 300 : 150));
}

function installCanvasSurface(el) {
  Object.defineProperties(el, {
    width: {
      configurable: true,
      enumerable: false,
      get() { return readUnsignedAttr(this, 'width', 300); },
      set(v) { writeUnsignedAttr(this, 'width', v); },
    },
    height: {
      configurable: true,
      enumerable: false,
      get() { return readUnsignedAttr(this, 'height', 150); },
      set(v) { writeUnsignedAttr(this, 'height', v); },
    },
    getContext: {
      configurable: true,
      enumerable: false,
      writable: true,
      value: function getContext(kind, attrs) {
        const doc = this.ownerDocument;
        const backend = doc ? doc._canvasBackend : null;
        if (backend && typeof backend.getContext === 'function') {
          const ctx = backend.getContext(this, kind, attrs);
          return ctx === undefined ? null : ctx;
        }
        return null;
      },
    },
    toDataURL: {
      configurable: true,
      enumerable: false,
      writable: true,
      value: function toDataURL(type, quality) {
        const doc = this.ownerDocument;
        const backend = doc ? doc._canvasBackend : null;
        if (backend && typeof backend.toDataURL === 'function') {
          const out = backend.toDataURL(this, type, quality);
          return out === undefined || out === null ? 'data:,' : String(out);
        }
        return 'data:,';
      },
    },
  });
}

export class VNode {
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.nodeId = _allocNodeId();
    this.parentNode = null;
    this.childNodes = [];
    this.ownerDocument = null;
    this.flags = 0;
    this._listenersOwner = this;
  }
  static get _childListEpoch() { return childListEpoch; }
  get parentElement() {
    const p = this.parentNode;
    return p && p.nodeType === 1 ? p : null;
  }
  get isConnected() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur.nodeType === 9;
  }
  get namespaceURI() { return null; }
  set namespaceURI(_v) {}
  get localName() { return null; }
  set localName(_v) {}
  get prefix() { return null; }
  set prefix(_v) {}
  get firstChild() { return this.childNodes.length ? this.childNodes[0] : null; }
  get lastChild() { return this.childNodes.length ? this.childNodes[this.childNodes.length - 1] : null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    return i > 0 ? sibs[i - 1] : null;
  }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    if (i < 0) return null;
    for (let k = i + 1; k < sibs.length; k++) if (sibs[k].nodeType === 1) return sibs[k];
    return null;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    if (i < 0) return null;
    for (let k = i - 1; k >= 0; k--) if (sibs[k].nodeType === 1) return sibs[k];
    return null;
  }
  get children() {
    const kids = this.childNodes;
    const out = [];
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c.nodeType === 1) out.push(c);
    }
    return makeNodeList(out);
  }
  get childElementCount() {
    const kids = this.childNodes;
    let n = 0;
    for (let i = 0; i < kids.length; i++) if (kids[i].nodeType === 1) n++;
    return n;
  }
  get firstElementChild() {
    for (const c of this.childNodes) if (c.nodeType === 1) return c;
    return null;
  }
  get lastElementChild() {
    for (let i = this.childNodes.length - 1; i >= 0; i--) if (this.childNodes[i].nodeType === 1) return this.childNodes[i];
    return null;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8 || this.nodeType === 4) {
      const d = this.data;
      return d === null || d === undefined ? '' : d;
    }
    const kids = this.childNodes;
    if (kids.length === 1) {
      const only = kids[0];
      const ot = only.nodeType;
      if (ot === 3 || ot === 4) {
        const d = only.data;
        return d === null || d === undefined ? '' : d;
      }
    }
    // 稀疏拼接：先收集文本块再 join，避免长子树下 out += 的反复拷贝；
    // 深度优先序与旧递归拼接逐字等价（元素/片段递归、文本/CDATA 计入）。
    const parts = [];
    const stack = [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    while (stack.length) {
      const c = stack.pop();
      const t = c.nodeType;
      if (t === 3 || t === 4) parts.push(c.data ?? '');
      else if (t === 1 || t === 11) {
        const ck = c.childNodes;
        for (let i = ck.length - 1; i >= 0; i--) stack.push(ck[i]);
      }
    }
    return parts.join('');
  }
  set textContent(value) {
    const v = value == null ? '' : String(value);
    if (this.nodeType === 3 || this.nodeType === 8 || this.nodeType === 4) {
      if ((this.data ?? '') === v) return;
      this.data = v;
      this._enqueueDirty(DIRTY.SUBTREE);
      return;
    }
    // 同值早退：单文本子节点且内容相同 / 空节点写空串时不重建子树、不产脏位。
    const kids = this.childNodes;
    const n = kids.length;
    if (n === 1 && kids[0].nodeType === 3 && (kids[0]._data ?? '') === v) return;
    if (n === 0 && v === '') return;
    // M14 热路径（逐帧 textContent 写）：单文本子节点仅改 _data（保节点身份，避免
    // detach+新建+attach 三趟树操作）。直写 _data 而非走 data setter，是为与旧
    // 路径脏记录形状逐位一致：旧 detach/insert 只记父节点记录（TEXT|CHILD_LIST|
    // REMOVE 合并后），setter 会额外记一条子文本 TEXT 记录（跨文档剪枝计数可观测）。
    // 单文本快路径不改 childNodes 结构、节点身份不变，故不递增拓扑 epoch（scene
    // pass walk 的 O(1) 命中在逐帧 HUD 文本更新期间保持有效）；select 选中性算法
    // 与旧 _detachChild/_afterChildInsert 同步复刻。
    if (n === 1 && kids[0].nodeType === 3 && v !== '') {
      kids[0]._data = v;
      const sel = (this.nodeType === 1 && this._tagLower === 'select') ? this : ancestorSelectOf(this);
      if (sel) runSelectSelectednessSetting(sel);
      this._enqueueDirty(DIRTY.TEXT | DIRTY.CHILD_LIST | DIRTY.REMOVE);
      return;
    }
    // 元素/文档/片段：替换全部子节点为单个文本节点（空串则清空）。
    for (let i = kids.length - 1; i >= 0; i--) this._detachChild(kids[i]);
    if (v !== '') {
      const text = makeTextFor(this, v);
      linkChild(this, text);
      this._afterChildInsert(text);
    }
    this._enqueueDirty(DIRTY.TEXT | DIRTY.CHILD_LIST);
  }
  contains(other) {
    if (other === this) return true;
    let cur = other;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  compareDocumentPosition(other) {
    // DOM 规范位掩码（M798）：DISCONNECTED=1, PRECEDING=2, FOLLOWING=4,
    // CONTAINS=8, CONTAINED_BY=16, IMPLEMENTATION_SPECIFIC=32。同节点→1；
    // 祖先→CONTAINS|PRECEDING(10)；后代→CONTAINED_BY|FOLLOWING(20)；同树无关
    // 节点→按树序 FOLLOWING(4)/PRECEDING(2)；异树→DISCONNECTED|
    // IMPLEMENTATION_SPECIFIC|（other 创建序在前 ? PRECEDING : FOLLOWING；
    // 规范该侧位由实现定义，vnode 以单调 nodeId 创建序近似）。
    const DISCONNECTED = 1; const PRECEDING = 2; const FOLLOWING = 4;
    const CONTAINS = 8; const CONTAINED_BY = 16; const IMPLEMENTATION_SPECIFIC = 32;
    if (!other || typeof other !== 'object' || typeof other.nodeType !== 'number') return 0;
    if (other === this) return DISCONNECTED;
    if (this.contains(other)) return CONTAINED_BY | FOLLOWING;
    if (typeof other.contains === 'function' && other.contains(this)) return CONTAINS | PRECEDING;
    let aRoot = this; while (aRoot.parentNode) aRoot = aRoot.parentNode;
    let bRoot = other; while (bRoot.parentNode) bRoot = bRoot.parentNode;
    if (aRoot !== bRoot) {
      const otherFirst = typeof other.nodeId === 'number' && typeof this.nodeId === 'number' && other.nodeId < this.nodeId;
      return DISCONNECTED | IMPLEMENTATION_SPECIFIC | (otherFirst ? PRECEDING : FOLLOWING);
    }
    return compareTreeOrder(this, other) < 0 ? FOLLOWING : PRECEDING;
  }
  cloneNode(_deep) {
    const cls = this.constructor;
    let copy;
    if (this.nodeType === 1) {
      copy = new VElement(this._tagLower, { svgNamespace: this._svgNamespace, fixed: this._svgFixed });
      copy._attrs = new Map(this._attrs);
      copy._cls = [...(this._cls || [])];
      copy._styleDecl._replaceEntries(this._styleDecl._entriesArray());
      copy._pseudo = new Set(this._pseudo);
      copy._svgNamespace = this._svgNamespace;
      copy._svgFixed = this._svgFixed;
      copy._value = this._value;
      copy._valueDirty = this._valueDirty;
      copy._checked = this._checked;
      copy._checkedDirty = this._checkedDirty;
      copy._indeterminate = this._indeterminate;
      copy._selected = this._selected;
      copy._selectedDirty = this._selectedDirty;
      copy._outputDefaultOverride = this._outputDefaultOverride ?? null;
    copy._customValidity = this._customValidity || '';
      copy._hidden = this._hidden;
      copy._disabled = this._disabled;
      copy._scrollTop = this._scrollTop;
      copy._scrollLeft = this._scrollLeft;
    } else if (this.nodeType === 3) {
      copy = new VText(this.data ?? '');
    } else if (this.nodeType === 8) {
      copy = new VComment(this.data ?? '');
    } else if (this.nodeType === 11) {
      copy = new VFragment();
    } else {
      copy = new cls();
    }
    if (_deep && this.childNodes.length) {
      for (const c of this.childNodes) {
        const cc = c.cloneNode(true);
        linkChild(copy, cc);
      }
    }
    if (this.ownerDocument) copy.ownerDocument = this.ownerDocument;
    return copy;
  }
  // ---- 内部脏通知 ----
  _enqueueDirty(mask) {
    // 拓扑 epoch 只由 linkChild/unlinkChild 的真实子节点挂载/摘除递增；纯 _data
    // 文本改写（单文本快路径）与已挂载节点的属性/样式脏位不改变树序。
    const doc = this.ownerDocument;
    if (doc && typeof doc._enqueueDirty === 'function') doc._enqueueDirty(this, mask);
  }
  _notifyRemovedFromTree() {
    // 无子节点的文本/注释/片段没有 id 索引可注销：appendChild/removeChild 热
    // 路径直接跳过文档调用，省一层方法分发与 childNodes 遍历。
    if (this.nodeType !== 1 && this.childNodes.length === 0) return;
    const doc = this.ownerDocument;
    if (doc && typeof doc._unregisterSubtree === 'function') doc._unregisterSubtree(this);
  }
  _notifyInsertedIntoTree() {
    if (this.nodeType !== 1 && this.childNodes.length === 0) return;
    const doc = this.ownerDocument;
    if (doc && typeof doc._registerSubtree === 'function') doc._registerSubtree(this);
  }
  _detachChild(child) {
    unlinkChild(this, child);
    child._notifyRemovedFromTree();
    const sel = (this.nodeType === 1 && this._tagLower === 'select') ? this : ancestorSelectOf(this);
    if (sel) runSelectSelectednessSetting(sel);
    this._enqueueDirty(DIRTY.CHILD_LIST | DIRTY.REMOVE);
  }
  _afterChildInsert(child) {
    child._notifyInsertedIntoTree();
    const sel = (this.nodeType === 1 && this._tagLower === 'select') ? this : ancestorSelectOf(this);
    if (sel) runSelectSelectednessSetting(sel);
    this._enqueueDirty(DIRTY.CHILD_LIST);
  }
  appendChild(node) {
    assertNodeArg(node, 'appendChild argument');
    const _tpl = templateViewOf(this);
    if (_tpl) return _tpl.appendChild(node);
    if (node.nodeType === 11) {
      // 逐个子节点搬移：按原长度上界逐个搬首节点，省掉 [...fragment.childNodes]
      // 拷贝；每次 appendChild 仍按原顺序摘除、adopt、登记与入脏。
      const src = node.childNodes;
      for (let i = 0, count = src.length; i < count; i++) {
        if (!src.length) break;
        this.appendChild(src[0]);
      }
      return node;
    }
    if (isAncestor(node, this)) throw new TypeError('cannot insert an ancestor into its own descendant');
    const targetDoc = this.nodeType === 9 ? this : this.ownerDocument;
    if (node.parentNode) node.parentNode._detachChild(node);
    adoptForInsert(node, targetDoc);
    linkChild(this, node);
    if (this.nodeType === 1 && this._svgFixed === true) adoptSubtreeNamespace(node, svgChildContext(this));
    this._afterChildInsert(node);
    return node;
  }
  insertBefore(node, ref) {
    assertNodeArg(node, 'insertBefore argument');
    const _tpl = templateViewOf(this);
    if (_tpl) return _tpl.insertBefore(node, ref);
    if (ref === null || ref === undefined) return this.appendChild(node);
    if (node === ref) return node;
    if (this.childNodes.indexOf(ref) < 0) throw new TypeError('reference node is not a child of this node');
    if (node.nodeType === 11) {
      const src = node.childNodes;
      for (let i = 0, count = src.length; i < count; i++) {
        if (!src.length) break;
        this.insertBefore(src[0], ref);
      }
      return node;
    }
    if (isAncestor(node, this)) throw new TypeError('cannot insert an ancestor into its own descendant');
    const targetDoc = this.nodeType === 9 ? this : this.ownerDocument;
    if (node.parentNode) node.parentNode._detachChild(node);
    adoptForInsert(node, targetDoc);
    linkChild(this, node, this.childNodes.indexOf(ref));
    if (this.nodeType === 1 && this._svgFixed === true) adoptSubtreeNamespace(node, svgChildContext(this));
    this._afterChildInsert(node);
    return node;
  }
  removeChild(child) {
    const _tpl = templateViewOf(this);
    if (_tpl && child && child.parentNode === _tpl) return _tpl.removeChild(child);
    if (!child || child.parentNode !== this) throw new TypeError('node is not a child of this node');
    this._detachChild(child);
    return child;
  }
  replaceChild(newNode, oldChild) {
    assertNodeArg(newNode, 'replaceChild argument');
    const _tpl = templateViewOf(this);
    if (_tpl && oldChild && oldChild.parentNode === _tpl) return _tpl.replaceChild(newNode, oldChild);
    if (!oldChild || oldChild.parentNode !== this) throw new TypeError('old child is not a child of this node');
    if (newNode === oldChild) return oldChild;
    const idx = this.childNodes.indexOf(oldChild);
    this._detachChild(oldChild);
    this.insertBefore(newNode, this.childNodes[idx] || null);
    return oldChild;
  }
  append(...items) {
    const _tpl = templateViewOf(this);
    if (_tpl) { _tpl.append(...items); return; }
    const nodes = normalizeNodeItems(this, items);
    if (!nodes.length) return;
    assertInsertableNodes(nodes, this);
    const frag = buildNodeFragment(this, nodes);
    if (frag.childNodes.length) this.appendChild(frag);
  }
  prepend(...items) {
    const _tpl = templateViewOf(this);
    if (_tpl) { _tpl.prepend(...items); return; }
    const nodes = normalizeNodeItems(this, items);
    if (!nodes.length) return;
    assertInsertableNodes(nodes, this);
    const excluded = new Set(nodes);
    let ref = this.firstChild;
    while (ref && excluded.has(ref)) ref = ref.nextSibling;
    const frag = buildNodeFragment(this, nodes);
    if (frag.childNodes.length) this.insertBefore(frag, ref);
  }
  replaceChildren(...items) {
    const _tpl = templateViewOf(this);
    if (_tpl) { _tpl.replaceChildren(...items); return; }
    const nodes = normalizeNodeItems(this, items);
    if (nodes.length) assertInsertableNodes(nodes, this);
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
    if (nodes.length) {
      const frag = buildNodeFragment(this, nodes);
      if (frag.childNodes.length) this.appendChild(frag);
    }
  }
  before(...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const nodes = normalizeNodeItems(this, items);
    if (!nodes.length) return;
    assertInsertableNodes(nodes, parent);
    const excluded = new Set(nodes);
    let ref = this.previousSibling;
    while (ref && excluded.has(ref)) ref = ref.previousSibling;
    const frag = buildNodeFragment(this, nodes);
    if (frag.childNodes.length) parent.insertBefore(frag, ref ? ref.nextSibling : parent.firstChild);
  }
  after(...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const nodes = normalizeNodeItems(this, items);
    if (!nodes.length) return;
    assertInsertableNodes(nodes, parent);
    const excluded = new Set(nodes);
    let ref = this.nextSibling;
    while (ref && excluded.has(ref)) ref = ref.nextSibling;
    const frag = buildNodeFragment(this, nodes);
    if (frag.childNodes.length) parent.insertBefore(frag, ref);
  }
  replaceWith(...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const nodes = normalizeNodeItems(this, items);
    assertInsertableNodes(nodes, parent);
    const excluded = new Set(nodes);
    let ref = this.nextSibling;
    while (ref && excluded.has(ref)) ref = ref.nextSibling;
    parent._detachChild(this);
    if (!nodes.length) return;
    const frag = buildNodeFragment(this, nodes);
    if (frag.childNodes.length) parent.insertBefore(frag, ref);
  }
  remove() {
    if (this.parentNode) this.parentNode._detachChild(this);
  }
  normalize() {
    // 合并相邻文本节点（简化版）。
    let i = 0;
    while (i < this.childNodes.length) {
      const cur = this.childNodes[i];
      if (cur.nodeType === 3 && this.childNodes[i + 1] && this.childNodes[i + 1].nodeType === 3) {
        cur.data = (cur.data ?? '') + (this.childNodes[i + 1].data ?? '');
        this._detachChild(this.childNodes[i + 1]);
        continue;
      }
      i++;
    }
    for (const c of [...this.childNodes]) c.normalize();
  }
  // ---- 事件 ----
  addEventListener(type, listener, options) { addListener(this, type, listener, options); }
  removeEventListener(type, listener, options) { removeListener(this, type, listener, options); }
  dispatchEvent(event) { return dispatchTo(this, event); }
}

export function adoptInto(node, doc) {
  node.ownerDocument = doc;
  for (const c of node.childNodes || []) adoptInto(c, doc);
}

export class VText extends VNode {
  constructor(data = '') {
    super(3, '#text');
    this._data = String(data ?? '');
  }
  get data() { return this._data; }
  set data(value) {
    const s = value == null ? '' : String(value);
    if (s === this._data) return;
    this._data = s;
    this._enqueueDirty(DIRTY.TEXT);
  }
  get nodeValue() { return this._data; }
  set nodeValue(v) { this.data = v; }
  get length() { return this._data.length; }
  cloneNode() {
    const c = new VText(this._data);
    c.ownerDocument = this.ownerDocument;
    return c;
  }
}
export class VCDataSection extends VNode {
  constructor(data = '') {
    super(4, '#cdata-section');
    this._data = String(data ?? '');
  }
  get data() { return this._data; }
  set data(value) {
    const s = value == null ? '' : String(value);
    if (s === this._data) return;
    this._data = s;
    this._enqueueDirty(DIRTY.TEXT);
  }
  get nodeValue() { return this._data; }
  set nodeValue(v) { this.data = v; }
  get length() { return this._data.length; }
  cloneNode() {
    const c = new VCDataSection(this._data);
    c.ownerDocument = this.ownerDocument;
    return c;
  }
}

export class VComment extends VNode {
  constructor(data = '') {
    super(8, '#comment');
    this._data = String(data ?? '');
  }
  get data() { return this._data; }
  set data(value) {
    const s = value == null ? '' : String(value);
    if (s === this._data) return;
    this._data = s;
    this._enqueueDirty(DIRTY.TEXT);
  }
  get nodeValue() { return this._data; }
  set nodeValue(v) { this.data = v; }
  cloneNode() {
    const c = new VComment(this._data);
    c.ownerDocument = this.ownerDocument;
    return c;
  }
}
export class VFragment extends VNode {
  constructor() { super(11, '#fragment'); }
  cloneNode(deep) {
    const c = new VFragment();
    c.ownerDocument = this.ownerDocument;
    if (deep) for (const k of this.childNodes) linkChild(c, k.cloneNode(true));
    return c;
  }
  // Fragment-scoped queries (M633): same walk as elements, root-exclusive.
  querySelector(selector) { return queryOne(this, selector, false); }
  querySelectorAll(selector) { return queryAll(this, selector, false); }
  getElementsByTagName(tag) {
    const t = String(tag).toUpperCase();
    return makeNodeList(collectMatchingElements(this, false, (e) => t === '*' || tagUpperMatches(e, t))); // M63
  }
  getElementsByTagNameNS(ns, localName) {
    return getElementsByTagNameNSImpl(this, false, ns, localName);
  }
  getElementsByClassName(cls) {
    return makeNodeList(collectMatchingElements(this, false, (e) => classTokensMatch(e, cls))); // M82 round 3
  }
}

// Listed form controls (M649/M689/M697): `form.elements`、form.length、校验、
// reset、submit/requestSubmit 共用 formElementsOf —— 按与 formOwnerOf 相同
// 的所有者语义（最近祖先 <form> 或同树 form= 属性按 id 外部关联；空串/未命中为
// null）在整棵根树内按树序收集。fieldset/legend 禁用继承见 isAncestorFieldsetDisabled（M751）。
// `fieldset` 本身是 listed 元素；嵌套 <form> 的后代归属最近祖先或显式 form=。
const FORM_LISTED_TAGS = new Set(['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea']);
/** M751: labelable 元素判定（label.control / labels 过滤共用）。 */
function isLabelableControl(el) {
  if (!el || el.nodeType !== 1) return false;
  const t = el._tagLower;
  if (t === 'textarea' || t === 'select' || t === 'button') return true;
  if (t === 'input') return inputEffectiveType(el) !== 'hidden';
  return false;
}
/** M689/M697: listed 控件的 form 所有者（form= 属性按 formsById 查，否则最近祖先 <form>）。 */
function listedControlOwner(el, formsById) {
  const formAttr = el._attrs.get('form');
  if (formAttr !== undefined) {
    if (formAttr === '') return null;
    return formsById.get(formAttr) ?? null;
  }
  let cur = el.parentNode;
  while (cur) {
    if (cur.nodeType === 1 && cur._tagLower === 'form') return cur;
    cur = cur.parentNode;
  }
  return null;
}
export function formElementsOf(formEl) {
  const out = [];
  if (!formEl || formEl.nodeType !== 1) return makeNodeList(out);
  const root = rootOfNode(formEl);
  const formsById = collectFormsById(root);
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (node.nodeType === 1 && FORM_LISTED_TAGS.has(node._tagLower) && listedControlOwner(node, formsById) === formEl) {
      out.push(node);
    }
    const kids = node.childNodes;
    if (!kids) continue;
    for (let i = kids.length - 1; i >= 0; i--) {
      const c = kids[i];
      if (c.nodeType === 1 || c.nodeType === 11) stack.push(c);
    }
  }
  return makeNodeList(out);
}
/** form.elements 实时集合（M723)：与 live options 同一形态——每 form 一个
 *  稳定身份集合（form.elements === form.elements)，长度/索引/item 与常用
 *  数组方法每次读取重算（根树内按所有者语义收集，故外部 form= 控件与
 *  DOM 增删、form/id/name 属性变化对已持引用立即可见）；indexed/length
 *  写为只读空操作。namedItem 按 HTMLFormControlsCollection 规则（M723)：
 *  唯一 id/name 匹配返回元素本身；多于一个匹配返回稳定的 RadioNodeList
 *  视图（长度/索引/item 实时，value 见 createRadioNodeList 头注）；
 *  无匹配返回 null。 */
function createLiveFormElements(formEl) {
  const read = () => formElementsOf(formEl);
  const target = [];
  Object.defineProperty(target, 'item', {
    value: function item(index) {
      const list = read();
      const i = Math.trunc(Number(index));
      if (!Number.isFinite(i) || i < 0 || i >= list.length) return null;
      return list[i];
    },
    enumerable: false, configurable: true, writable: true,
  });
  Object.defineProperty(target, 'namedItem', {
    value: function namedItem(name) {
      const n = String(name);
      const matches = read().filter(
        (el) => el._attrs.get('id') === n || (el._attrs.get('name') ?? null) === n,
      );
      if (matches.length === 0) return null;
      if (matches.length === 1) return matches[0];
      return radioNodeListFor(formEl, n);
    },
    enumerable: false, configurable: true, writable: true,
  });
  for (const name of LIVE_ARRAY_METHODS) {
    const fn = Array.prototype[name];
    if (typeof fn !== 'function') continue;
    Object.defineProperty(target, name, {
      value: function liveArrayMethod(...args) { return fn.apply(read(), args); },
      enumerable: false, configurable: true, writable: true,
    });
  }
  Object.defineProperty(target, Symbol.iterator, {
    value: function liveIterator() { return read()[Symbol.iterator](); },
    enumerable: false, configurable: true, writable: true,
  });
  const isIndexKey = (prop) => typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'length') return read().length;
      if (isIndexKey(prop)) return read()[Number(prop)];
      return Reflect.get(t, prop, t);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (isIndexKey(prop)) return Number(prop) < read().length;
      return Reflect.has(t, prop);
    },
    ownKeys(t) {
      const list = read();
      const keys = [];
      for (let i = 0; i < list.length; i++) keys.push(String(i));
      keys.push('length');
      return keys;
    },
    getOwnPropertyDescriptor(t, prop) {
      if (prop === 'length') {
        return { value: read().length, writable: true, enumerable: false, configurable: false };
      }
      if (isIndexKey(prop)) {
        const list = read();
        const i = Number(prop);
        return i < list.length ? { value: list[i], writable: false, enumerable: true, configurable: true } : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    set(t, prop, value) {
      if (prop === 'length' || isIndexKey(prop)) return true;
      return Reflect.set(t, prop, value);
    },
  });
}
/** RadioNodeList 成员值（M723/R2)：HTML 规范下 radio input 的 value 是其
 *  value 内容属性，无属性时 IDL 值（经 input.value 净化，本 vnode 返回 ''）
 *  不能代替缺失——缺失时按规范缺省 'on'。成员值口径（仅 radio 成员）：
 *  `value` 内容属性存在则取属性串，否则 'on'。
 *  注：当 radio 无 value 属性但 `_valueDirty` 为真（JS `el.value = ...`），
 *  浏览器 IDL value 亦会返回该 JS 值而 RadioNodeList 仍按内容属性走 'on'；
 *  本 vnode 不单独建模 RadioNodeList 与 IDL value 在该情形下的分歧，
 *  以内容属性为准，与规范步骤一致。 */
function radioMemberValue(member) {
  if (!member || member._tagLower !== 'input' || inputEffectiveType(member) !== 'radio') return '';
  const attr = member._attrs.get('value');
  return attr === undefined ? 'on' : String(attr);
}
/** RadioNodeList 视图（M723)：name 匹配的多成员组稳定身份视图；length/
 *  索引/item 每次读取重算（成员集合按 id/name 匹配）。value 按 WHATWG
 *  HTML §2.6.4.2 RadioNodeList/value 步骤：getter 只认 radio input 成员，
 *  返回首个 checked radio 的值（无则 ''）；setter 只把值匹配的第一个
 *  radio 设 checked=true，其余成员（含非 radio）选中态不变。成员值见
 *  radioMemberValue（无 value 属性的 radio 为 'on'）。 */
function createRadioNodeList(formEl, name) {
  const read = () => formElementsOf(formEl).filter(
    (el) => el._attrs.get('id') === name || (el._attrs.get('name') ?? null) === name,
  );
  const readRadios = () => read().filter(
    (el) => el._tagLower === 'input' && inputEffectiveType(el) === 'radio',
  );
  const target = [];
  // Array `length` is non-configurable on the target; the proxy get trap
  // below serves the live length instead of a defined accessor.
  Object.defineProperties(target, {
    value: {
      configurable: true, enumerable: false,
      get() {
        for (const m of readRadios()) if (m.checked) return radioMemberValue(m);
        return '';
      },
      set(v) {
        const want = v == null ? '' : String(v);
        for (const m of readRadios()) {
          if (radioMemberValue(m) === want) { m.checked = true; break; }
        }
      },
    },
    item: {
      configurable: true, enumerable: false, writable: true,
      value: function item(index) {
        const list = read();
        const i = Math.trunc(Number(index));
        if (!Number.isFinite(i) || i < 0 || i >= list.length) return null;
        return list[i];
      },
    },
  });
  const isIndexKey = (prop) => typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'length') return read().length;
      if (isIndexKey(prop)) return read()[Number(prop)];
      return Reflect.get(t, prop, t);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (isIndexKey(prop)) return Number(prop) < read().length;
      return Reflect.has(t, prop);
    },
    ownKeys(t) {
      const list = read();
      const keys = [];
      for (let i = 0; i < list.length; i++) keys.push(String(i));
      return keys;
    },
    getOwnPropertyDescriptor(t, prop) {
      if (isIndexKey(prop)) {
        const list = read();
        const i = Number(prop);
        return i < list.length ? { value: list[i], writable: false, enumerable: true, configurable: true } : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    set(t, prop, value) {
      if (isIndexKey(prop)) return true;
      return Reflect.set(t, prop, value);
    },
  });
}
function radioNodeListFor(formEl, name) {
  if (!formEl._radioNodeLists) formEl._radioNodeLists = new Map();
  if (!formEl._radioNodeLists.has(name)) {
    formEl._radioNodeLists.set(name, createRadioNodeList(formEl, name));
  }
  return formEl._radioNodeLists.get(name);
}

/** M751: <form> 命名访问器单点（HTMLFormElement named getter）。与
 *  HTMLFormControlsCollection 的 namedItem 同匹配口径（元素 id 或 name），
 *  但无匹配返回 undefined（namedItem 返回 null），多匹配返回稳定
 *  RadioNodeList、唯一匹配返回元素本身。内置面（elements/length/submit/
 *  requestSubmit/reset/checkValidity/reportValidity/noValidate 与全部反射/
 *  原型面）由调用方先行短路，此处只在 `!(prop in target)` 时被调用。 */
function formNamedItem(formEl, name) {
  const matches = formElementsOf(formEl).filter(
    (el) => el._attrs.get('id') === name || (el._attrs.get('name') ?? null) === name,
  );
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];
  return radioNodeListFor(formEl, name);
}

/** M751: fieldset 后代 listed 控件（树序，含嵌套 fieldset 内的控件；
 *  控件本身即视为后代，不含 fieldset 自身）。与 formElementsOf 同口径
 *  返回 NodeList 快照供 live 集合每次读取重算。 */
function fieldsetElementsOf(fieldsetEl) {
  const out = [];
  if (!fieldsetEl || fieldsetEl.nodeType !== 1) return makeNodeList(out);
  const stack = [];
  pushChildNodesReversed(stack, fieldsetEl);
  while (stack.length) {
    const c = stack.pop();
    if (c.nodeType === 1) {
      if (FORM_LISTED_TAGS.has(c._tagLower)) out.push(c);
      pushChildNodesReversed(stack, c);
    } else if (c.nodeType === 11) {
      pushChildNodesReversed(stack, c);
    }
  }
  return makeNodeList(out);
}

/** M751: fieldset.elements live 集合（镜像 createLiveFormElements 形态，
 *  稳定身份、length/索引/item 与数组方法每次读取重算；HTMLFieldSetElement
 *  的 elements 无 namedItem，多 id/name 匹配只经索引访问）。 */
function createLiveFieldsetElements(fieldsetEl) {
  const read = () => fieldsetElementsOf(fieldsetEl);
  const target = [];
  Object.defineProperty(target, 'item', {
    value: function item(index) {
      const list = read();
      const i = Math.trunc(Number(index));
      if (!Number.isFinite(i) || i < 0 || i >= list.length) return null;
      return list[i];
    },
    enumerable: false, configurable: true, writable: true,
  });
  for (const name of LIVE_ARRAY_METHODS) {
    const fn = Array.prototype[name];
    if (typeof fn !== 'function') continue;
    Object.defineProperty(target, name, {
      value: function liveArrayMethod(...args) { return fn.apply(read(), args); },
      enumerable: false, configurable: true, writable: true,
    });
  }
  Object.defineProperty(target, Symbol.iterator, {
    value: function liveIterator() { return read()[Symbol.iterator](); },
    enumerable: false, configurable: true, writable: true,
  });
  const isIndexKey = (prop) => typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop);
  return new Proxy(target, {
    get(t, prop) {
      if (prop === 'length') return read().length;
      if (isIndexKey(prop)) return read()[Number(prop)];
      return Reflect.get(t, prop, t);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (isIndexKey(prop)) return Number(prop) < read().length;
      return Reflect.has(t, prop);
    },
    ownKeys(t) {
      const list = read();
      const keys = [];
      for (let i = 0; i < list.length; i++) keys.push(String(i));
      keys.push('length');
      return keys;
    },
    getOwnPropertyDescriptor(t, prop) {
      if (prop === 'length') {
        return { value: read().length, writable: true, enumerable: false, configurable: false };
      }
      if (isIndexKey(prop)) {
        const list = read();
        const i = Number(prop);
        return i < list.length ? { value: list[i], writable: false, enumerable: true, configurable: true } : undefined;
      }
      return Reflect.getOwnPropertyDescriptor(t, prop);
    },
    set(t, prop, value) {
      if (prop === 'length' || isIndexKey(prop)) return true;
      return Reflect.set(t, prop, value);
    },
  });
}

/** M751: <label> 的 labeled control。for 非空时按同树首个 id 匹配（命中
 *  非 labelable 元素返回 null，与规范 labeled control algorithm 一致）；
 *  否则取首个 labelable 后代（树序）；无则 null。 */
function labeledControlOf(labelEl) {
  const forAttr = labelEl._attrs.get('for');
  if (forAttr !== undefined && forAttr !== '') {
    const root = rootOfNode(labelEl);
    let found = null;
    if (root) {
      const stack = [root];
      while (stack.length) {
        const node = stack.pop();
        if (node.nodeType === 1 && node._attrs.get('id') === forAttr) { found = node; break; }
        const kids = node.childNodes;
        if (!kids) continue;
        for (let i = kids.length - 1; i >= 0; i--) {
          const c = kids[i];
          if (c.nodeType === 1 || c.nodeType === 11) stack.push(c);
        }
      }
    }
    return found && isLabelableControl(found) ? found : null;
  }
  let result = null;
  const stack = [];
  pushChildNodesReversed(stack, labelEl);
  while (stack.length) {
    const c = stack.pop();
    if (c.nodeType === 1) {
      if (isLabelableControl(c)) { result = c; break; }
      pushChildNodesReversed(stack, c);
    } else if (c.nodeType === 11) {
      pushChildNodesReversed(stack, c);
    }
  }
  return result;
}

/** M751: el 是否为 lab 的 labeled control（供 .labels 过滤复用单点口径）。 */
function labelForElement(lab, el) {
  return labeledControlOf(lab) === el;
}

/** Shared getElementsByTagNameNS walk (element/document/fragment scopes, M633). */
export function getElementsByTagNameNSImpl(root, includeRoot, ns, localName) {
  const n = ns == null ? '' : String(ns);
  const ln = localName == null ? '' : String(localName);
  const wantLocal = ln === '*' ? '*' : ln.toLowerCase();
  // M63: streaming collect; VElement ns/local reads mirror the getters.
  return makeNodeList(collectMatchingElements(root, includeRoot, (e) => {
    if (n !== '') {
      const elNs = typeof e._svgNamespace === 'boolean' ? (e._svgNamespace ? _SVG_NS : _HTML_NS) : (e.namespaceURI ?? '');
      if (elNs !== n) return false;
    }
    if (wantLocal === '*') return true;
    const canon = e._tagCanonical;
    if (typeof canon === 'string' && canon.indexOf(':') >= 0) return String(e.localName ?? e._tagLower ?? '').toLowerCase() === wantLocal;
    return (typeof e._tagLower === 'string' ? e._tagLower : String(e.localName ?? e._tagLower ?? '').toLowerCase()) === wantLocal;
  }));
}

/**
 * dataset 代理：驼峰键 <-> data-kebab 属性双向映射。
 * 有效 dataset 名须为合法 camelCase（非空、不以 `-`/数字开头、不含 `-`）；
 * `data-` 空后缀属性永不暴露；无效键读取 undefined、写入/删除无操作。
 * 无同名 data-* 属性时 Object.prototype 成员名回退原型（toString 等）。
 */
function isValidDatasetKey(prop) {
  return typeof prop === 'string' && prop.length > 0 && !prop.includes('-') && !/^[0-9]/.test(prop);
}
function datasetBackedAttr(el, prop) {
  return isValidDatasetKey(prop) ? 'data-' + datasetKeyToAttrKey(prop) : null;
}
function createDataset(el) {
  return new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const attr = datasetBackedAttr(el, prop);
      if (attr !== null) {
        const v = el.getAttribute(attr);
        if (v !== null) return v;
      }
      if (prop in Object.prototype) return Object.prototype[prop];
      return undefined;
    },
    set(_t, prop, value) {
      if (typeof prop !== 'string') return true;
      const attr = datasetBackedAttr(el, prop);
      if (attr !== null) el.setAttribute(attr, String(value));
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop !== 'string') return true;
      const attr = datasetBackedAttr(el, prop);
      if (attr !== null) el.removeAttribute(attr);
      return true;
    },
    has(_t, prop) {
      const attr = typeof prop === 'string' ? datasetBackedAttr(el, prop) : null;
      return attr !== null && el.hasAttribute(attr);
    },
    ownKeys() {
      const keys = [];
      for (const name of el._attrs.keys()) {
        if (name.startsWith('data-') && name.length > 5) keys.push(attrKeyToDatasetKey(name));
      }
      return keys;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const attr = datasetBackedAttr(el, prop);
      if (attr === null || !el.hasAttribute(attr)) return undefined;
      return { value: el.getAttribute(attr), writable: true, enumerable: true, configurable: true };
    },
  });
}

/**
 * attributes 视图：instanceof Map、get/has/size/迭代读取内部 `_attrs`；
 * set/delete/clear 转发到 setAttribute/removeAttribute，保持 id 索引、class 缓存、
 * style 声明与选择器判定单一事实源。
 */
function createAttributesView(el) {
  const target = el._attrs;
  // 键名与 getAttribute/setAttribute 同口径规范化（HTML 小写 / SVG 白名单），
  // 使 view.get('ID') 与 getAttribute('ID') 一致命中同一属性。
  const keyOf = (key) => (typeof el._attrKey === 'function' ? el._attrKey(String(key)) : String(key));
  const proxy = new Proxy(target, {
    get(t, prop) {
      if (prop === 'set') {
        return (key, value) => {
          el.setAttribute(keyOf(key), value == null ? '' : String(value));
          return proxy;
        };
      }
      if (prop === 'get') {
        return (key) => t.get(keyOf(key));
      }
      if (prop === 'has') {
        return (key) => t.has(keyOf(key));
      }
      if (prop === 'delete') {
        return (key) => {
          const k = keyOf(key);
          const had = el.hasAttribute(k);
          if (had) el.removeAttribute(k);
          return had;
        };
      }
      if (prop === 'clear') {
        return () => {
          for (const k of [...t.keys()]) el.removeAttribute(k);
        };
      }
      if (prop === 'size') return t.size;
      if (prop === Symbol.iterator) return t[Symbol.iterator].bind(t);
      if (prop === 'forEach') {
        return (cb, thisArg) => {
          t.forEach((value, key) => cb.call(thisArg, value, key, proxy));
        };
      }
      if (typeof prop === 'string' && typeof t[prop] === 'function') return t[prop].bind(t);
      return Reflect.get(t, prop, t);
    },
  });
  return proxy;
}

export class VElement extends VNode {
  constructor(tag, options) {
    const raw = String(tag == null || tag === '' ? 'div' : tag);
    const lower = raw.toLowerCase();
    const opts = options && typeof options === 'object' ? options : {};
    const isSvg = opts.svgNamespace === true || (opts.svgNamespace === undefined && lower === 'svg');
    const fixed = opts.fixed === true || lower === 'svg';
    const displayTag = isSvg ? canonicalSvgTagName(raw) : raw.toUpperCase();
    super(1, displayTag);
    this._tagLower = lower;
    this._tagUpper = raw.toUpperCase();
    this._tagDisplay = displayTag;
    this._tagCanonical = isSvg ? displayTag : lower;
    this.tagName = displayTag;
    this.nodeName = displayTag;
    this._attrs = new Map();
    this._attributesView = null;
    this._cls = [];
    this._pseudo = new Set();
    this._svgNamespace = isSvg;
    this._svgFixed = fixed;
    this._value = undefined;
    this._valueDirty = false;
    this._checked = false;
    this._checkedDirty = false;
    this._indeterminate = false;
    this._selected = false;
    this._selectedDirty = false;
    this._outputDefaultOverride = null;
    this._customValidity = '';
    this._hidden = false;
    this._disabled = false;
    this._scrollTop = 0;
    this._scrollLeft = 0;
    this._styleAttrSyncing = false;
    this._styleDecl = createStyleDeclaration(() => this._onStyleDeclarationChange());
    this.style = this._styleDecl;
    this.dataset = createDataset(this);
    const self = this;
    // Proxy-backed DOMTokenList: numeric indexing + iterators read live
    // `_cls` (M633); method surface below stays the single implementation.
    this.classList = new Proxy({
      get length() { return self._cls.length; },
      item(i) {
        // WebIDL unsigned long：先截断再界限检查（item(1.9) -> 第 2 项）。
        const n = Math.trunc(Number(i));
        if (!Number.isFinite(n) || n < 0 || n >= self._cls.length) return null;
        return self._cls[n];
      },
      contains(t) { return self._cls.includes(validateClassToken(t)); },
      add(...tokens) {
        // Atomic (DOMTokenList spec): validate every token before mutating,
        // so an invalid token throws with no partial mutation.
        for (let i = 0; i < tokens.length; i++) tokens[i] = validateClassToken(tokens[i]);
        let changed = false;
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (!self._cls.includes(tok)) { self._cls.push(tok); changed = true; }
        }
        if (changed) self._syncClassAttr(DIRTY.CLASS);
      },
      remove(...tokens) {
        for (let i = 0; i < tokens.length; i++) tokens[i] = validateClassToken(tokens[i]);
        let changed = false;
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          const idx = self._cls.indexOf(tok);
          if (idx >= 0) { self._cls.splice(idx, 1); changed = true; }
        }
        if (changed) self._syncClassAttr(DIRTY.CLASS);
      },
      toggle(token, force) {
        // M14：单次 indexOf 同时定 presence 与删除位（旧实现 includes + indexOf 两趟）。
        const tok = validateClassToken(token);
        const idx = self._cls.indexOf(tok);
        const has = idx >= 0;
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) { self._cls.push(tok); self._syncClassAttr(DIRTY.CLASS); }
        else if (!want && has) { self._cls.splice(idx, 1); self._syncClassAttr(DIRTY.CLASS); }
        return want;
      },
      replace(oldToken, newToken) {
        const o = validateClassToken(oldToken);
        const nw = validateClassToken(newToken);
        const i = self._cls.indexOf(o);
        if (i < 0) return false;
        if (nw !== o && self._cls.includes(nw)) {
          self._cls.splice(i, 1);
        } else {
          self._cls[i] = nw;
        }
        self._syncClassAttr(DIRTY.CLASS);
        return true;
      },
      forEach(cb, thisArg) {
        if (typeof cb !== 'function') throw new TypeError('classList.forEach requires a function');
        const api = this;
        self._cls.slice().forEach((token, index) => cb.call(thisArg, token, index, api));
      },
      entries() { return self._cls.entries(); },
      keys() { return self._cls.keys(); },
      values() { return self._cls.values(); },
      get value() { return self._cls.join(' '); },
      set value(v) {
        // Update `_cls` in place (never swap the array object) so iterators
        // handed out earlier stay live views of the token set.
        self._assignClassString(v == null ? '' : String(v));
        self._syncClassAttr(DIRTY.CLASS);
      },
      [Symbol.iterator]() { return self._cls[Symbol.iterator](); },
      // DOMTokenList.supports (M649): only `forced-colors` is modelled; any
      // other token reports false (never throws for empty/whitespace-only).
      supports(token) {
        const t = String(token == null ? '' : token).trim();
        if (!t || ASCII_WHITESPACE_RE.test(t)) return false;
        return t === 'forced-colors';
      },
      toString() { return self._cls.join(' '); },
    }, {
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          const v = self._cls[Number(prop)];
          return v === undefined ? undefined : v;
        }
        return Reflect.get(target, prop, target);
      },
    });
    if (lower === 'form') {
      // M751: HTMLFormElement 命名访问器需在实例层拦截未定义属性名；仅 form
      // 元素包一层 get 陷阱代理（其余面经 Reflect 透传，this 保持 receiver）。
      // 陷阱只在目标无同名自有/原型面时才查命名匹配，内置面永不遮蔽。
      const formSelf = this;
      const installRest = () => {
        if (lower === 'img') installImageSurface(formSelf);
        else if (lower === 'script' && !this._svgNamespace) installScriptSurface(formSelf);
        else if (lower === 'canvas') installCanvasSurface(formSelf);
        else if (lower === 'progress') installProgressSurface(formSelf);
        else if (lower === 'meter') installMeterSurface(formSelf);
        else if (lower === 'output') installOutputSurface(formSelf);
        else if (lower === 'option') installOptionSurface(formSelf);
        else if (lower === 'select') installSelectSurface(formSelf);
        // M856：表格面仅 HTML 命名空间（SVG <table>/<td> 同标签不装面）。
        if (!this._svgNamespace && TABLE_CELL_TAGS.has(lower)) installTableCellSurface(formSelf);
        else if (!this._svgNamespace && lower === 'table') installTableSurface(formSelf);
        else if (!this._svgNamespace && lower === 'tr') installTableRowSurface(formSelf);
        if (lower === 'input') installInputSurface(formSelf);
        if (lower === 'input' || lower === 'textarea' || lower === 'select' || lower === 'button') installValidationSurface(formSelf);
        if (lower === 'form') installFormSurface(formSelf);
      };
      installGenericReflection(this);
      installRest();
      // 陷阱内必须用代理自身做所有者身份比较：树内 parentNode 链存的是代理
      // 对象，传 raw target 给 formElementsOf 会恒不匹配（M751 实证）。
      let selfProxy = null;
      const proxy = new Proxy(this, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && !(prop in target)) {
            const hit = formNamedItem(selfProxy || target, prop);
            if (hit !== null && hit !== undefined) return hit;
            return undefined;
          }
          return Reflect.get(target, prop, receiver);
        },
        has(target, prop) {
          if (Reflect.has(target, prop)) return true;
          if (typeof prop === 'string') {
            const hit = formNamedItem(selfProxy || target, prop);
            return hit !== null && hit !== undefined;
          }
          return false;
        },
      });
      selfProxy = proxy;
      return proxy;
    }
    installGenericReflection(this);
    if (lower === 'img') installImageSurface(this);
    else if (lower === 'script' && !this._svgNamespace) installScriptSurface(this);
    else if (lower === 'canvas') installCanvasSurface(this);
    else if (lower === 'progress') installProgressSurface(this);
    else if (lower === 'meter') installMeterSurface(this);
    else if (lower === 'output') installOutputSurface(this);
    else if (lower === 'option') installOptionSurface(this);
    else if (lower === 'select') installSelectSurface(this);
    // M856：表格面仅 HTML 命名空间（SVG <table>/<td> 同标签不装面）。
    if (!this._svgNamespace && TABLE_CELL_TAGS.has(lower)) installTableCellSurface(this);
    else if (!this._svgNamespace && lower === 'table') installTableSurface(this);
    else if (!this._svgNamespace && lower === 'tr') installTableRowSurface(this);
    if (lower === 'input') installInputSurface(this);
    if (lower === 'input' || lower === 'textarea' || lower === 'select' || lower === 'button') installValidationSurface(this);
    if (lower === 'form') installFormSurface(this);
  }
  /**
   * 命名空间在元素创建/解析时固定；挂载时由 adoptSubtreeNamespace 为尚未固定者定型。
   * SVG 元素保留规范标签大小写，属性键按 SVG 白名单规范化；HTML 元素一律小写。
   */
  _adoptNamespace(svg) {
    if (this._svgFixed) return;
    this._svgFixed = true;
    this._svgNamespace = svg === true;
    if (this._svgNamespace) {
      const canonical = canonicalSvgTagName(this._tagLower);
      this._tagCanonical = canonical;
      this.tagName = canonical;
      this.nodeName = canonical;
      const entries = [...this._attrs.entries()];
      this._attrs.clear();
      for (const [k, v] of entries) this._attrs.set(canonicalAttrName(k, true), v);
      // M768 R2 nit: an HTML <script> adopted into SVG loses the script
      // reflection surface (parsed / createElementNS SVG scripts never get one).
      if (this._tagLower === 'script') {
        for (const prop of ['src', 'type', 'async', 'defer', 'noModule']) {
          delete this[prop];
        }
      }
      // M856：HTML 表格元素被 adopt 进 SVG 时同步摘除表格面（同 script 口径）。
      if (TABLE_CELL_TAGS.has(this._tagLower)) {
        for (const prop of ['colSpan', 'rowSpan', 'cellIndex', 'headers', 'scope', 'abbr']) {
          delete this[prop];
        }
      } else if (this._tagLower === 'table') {
        for (const prop of ['caption', 'tHead', 'tFoot', 'rows', 'tBodies', 'deleteRow', 'insertRow', 'deleteCaption', 'createCaption', 'createTHead', 'createTFoot', 'createTBody']) {
          delete this[prop];
        }
      } else if (this._tagLower === 'tr') {
        for (const prop of ['rowIndex', 'sectionRowIndex', 'cells', 'insertCell', 'deleteCell']) {
          delete this[prop];
        }
      }
    }
  }
  _isSvgContext() {
    return this._svgNamespace === true;
  }
  _attrKey(name) {
    return canonicalAttrName(String(name), this._svgNamespace === true);
  }
  _onStyleDeclarationChange() {
    if (this._styleAttrSyncing) return;
    const css = this._styleDecl.cssText;
    if (this._attrs.has('style') && this._attrs.get('style') === css) return;
    this._attrs.set('style', css);
    this._enqueueDirty(DIRTY.STYLE | DIRTY.ATTR);
  }
  /**
   * M760：零分配判定 class 属性原文 s（ASCII 空白分词 + 去重规范化）是否与
   * 当前 `_cls` 逐 token 相同，供同态早退（不建解析数组、不 splice）。
   */
  _classStringMatches(s) {
    const cls = this._cls;
    const n = s.length;
    const m = cls.length;
    let i = 0;
    let k = 0;
    while (i < n) {
      let code = s.charCodeAt(i);
      while (i < n && (code === 32 || code === 9 || code === 10 || code === 12 || code === 13)) {
        i++;
        code = i < n ? s.charCodeAt(i) : -1;
      }
      if (i >= n) break;
      let j = i + 1;
      while (j < n) {
        const d = s.charCodeAt(j);
        if (d === 32 || d === 9 || d === 10 || d === 12 || d === 13) break;
        j++;
      }
      const len = j - i;
      let dup = false;
      for (let q = 0; q < k; q++) {
        const cq = cls[q];
        if (cq.length === len) {
          let eq = true;
          for (let t = 0; t < len; t++) {
            if (cq.charCodeAt(t) !== s.charCodeAt(i + t)) { eq = false; break; }
          }
          if (eq) { dup = true; break; }
        }
      }
      if (!dup) {
        if (k >= m) return false;
        const ck = cls[k];
        if (ck.length !== len) return false;
        for (let t = 0; t < len; t++) {
          if (ck.charCodeAt(t) !== s.charCodeAt(i + t)) return false;
        }
        k++;
      }
      i = j;
    }
    return k === m;
  }
  /**
   * M760：按 class 属性原文更新 `_cls`（原地更新保持迭代器存活）。规范化结果
   * 与当前 `_cls` 相同时零分配跳过解析；单 token 串走免 parseClassList 快路径。
   */
  _assignClassString(s) {
    if (this._classStringMatches(s)) {
      const norm = this._cls.join(' ');
      if (this._attrs.get('class') !== norm) this._attrs.set('class', norm);
      return;
    }
    if (s.length === 0) {
      this._cls.length = 0;
      this._attrs.set('class', '');
      return;
    }
    let single = true;
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) { single = false; break; }
    }
    if (single) {
      if (this._cls.length === 1) this._cls[0] = s;
      else { this._cls.length = 0; this._cls.push(s); }
      this._attrs.set('class', s);
      return;
    }
    const parsed = parseClassList(s);
    this._cls.length = 0;
    for (let i = 0; i < parsed.length; i++) this._cls.push(parsed[i]);
    this._attrs.set('class', this._cls.join(' '));
  }
  _syncClassAttr(mask) {
    // 浏览器语义：classList 清空后 class="" 属性仍保留。
    this._attrs.set('class', this._cls.join(' '));
    this._enqueueDirty(mask | DIRTY.ATTR);
  }
  /**
   * M14：`_setAttrRaw(name,value)` 入口统一走 _attrKey 规范化；调用方已规范化
   * 时应直调 `_setAttrRawKey(key,val)` 省去二次 toLowerCase/String。保留旧名作
   * 兼容垫片（零调用点依赖热路径行为变更，垫片与旧实现逐行等同）。
   */
  _setAttrRaw(name, value) {
    return this._setAttrRawKey(this._attrKey(name), value == null ? '' : String(value));
  }
  _setAttrRawKey(key, value, extraMask = 0) {
    const val = value == null ? '' : String(value);
    const oldId = key === 'id' ? (this._attrs.get('id') ?? null) : null;
    const prevClassAttr = key === 'class' ? (this._attrs.get('class') ?? null) : null;
    this._attrs.set(key, val);
    if (key === 'src' && this._tagLower === 'img') {
      // No-op dedup only for a src that is genuinely loaded or genuinely still
      // loading. A failed (error) or loader-less previous attempt left
      // _imgLoadedOnce=false and _imgPendingSrc=null, so setting the same src
      // again retries the load instead of staying incomplete forever.
      const stillLoaded = val === (this._imgLastSrc ?? null)
        && this._imgLoadedOnce === true
        && this._imgComplete === true
        && this._decodedImage != null;
      const stillLoading = val !== ''
        && val === (this._imgLastSrc ?? null)
        && this._imgPendingSrc === val;
      if (!stillLoaded && !stillLoading) {
        this._imgLastSrc = val;
        this._imgComplete = undefined;
        requestImageLoad(this);
      }
    }
    if (key === 'class') {
      // In-place update keeps classList iterators handed out earlier live.
      // 同值早退（M32）：val 与写入前既存属性逐字相同时 _cls 必然已与之
      // 一致（不变量：_cls 是 class 属性的规范化形），跳过重解析+splice+join；
      // 仅空格/重复 token 差异的同义串仍走规范化回写，与旧行为逐字等价。
      // 注意须在开头 _attrs.set 后以 prevClassAttr（写入前快照）比对。
      if (val !== prevClassAttr) this._assignClassString(val);
    }
    if (key === 'style') {
      this._styleAttrSyncing = true;
      try {
        this._styleDecl._replaceFromAttributeValue(val);
        const normalized = this._styleDecl.cssText;
        if (normalized !== val) this._attrs.set('style', normalized);
      } finally {
        this._styleAttrSyncing = false;
      }
    }
    if (key === 'value' && (this._tagLower === 'input' || this._tagLower === 'textarea'
      || this._tagLower === 'button' || this._tagLower === 'option')
      && !this._valueDirty) {
      if (this._tagLower === 'textarea') this.textContent = val;
      else this._value = val;
    }
    if (key === 'checked' && this._tagLower === 'input' && !this._checkedDirty) { this._checked = true; enforceRadioGroupExclusivity(this); }
    if (key === 'selected' && this._tagLower === 'option' && !this._selectedDirty) {
      this._selected = true;
      const sel = ancestorSelectOf(this);
      if (sel) runSelectSelectednessSetting(sel);
    }
    if (key === 'multiple' && this._tagLower === 'select') {
      runSelectSelectednessSetting(this);
    }
    if (key === 'size' && this._tagLower === 'select') {
      runSelectSelectednessSetting(this);
    }
    if (key === 'disabled') this._disabled = true;
    if (key === 'hidden') this._hidden = true;
    if (key === 'id') this._notifyIdChange(oldId, val || null);
    if (key === 'width' || key === 'height') notifyCanvasBackingSize(this, key);
    this._enqueueDirty(DIRTY.ATTR | extraMask);
  }
  _removeAttrRaw(name) {
    return this._removeAttrRawKey(this._attrKey(name));
  }
  _removeAttrRawKey(key) {
    const oldId = key === 'id' ? (this._attrs.get('id') ?? null) : null;
    const had = this._attrs.delete(key);
    if (key === 'src' && this._tagLower === 'img') {
      this._imgComplete = undefined;
      this._imgLoadedOnce = false;
      this._imgPendingSrc = null;
      if ((this._imgLastSrc ?? null) !== null) {
        this._imgLastSrc = null;
        requestImageLoad(this);
      }
    }
    if (key === 'class') this._cls.length = 0;
    if (key === 'style') {
      this._styleAttrSyncing = true;
      try { this._styleDecl._replaceEntries([]); } finally { this._styleAttrSyncing = false; }
    }
    if (key === 'checked' && this._tagLower === 'input' && !this._checkedDirty) this._checked = false;
    if (key === 'disabled') this._disabled = false;
    if (key === 'hidden') this._hidden = false;
    if (key === 'selected' && this._tagLower === 'option' && !this._selectedDirty) {
      this._selected = false;
      const sel = ancestorSelectOf(this);
      if (sel) runSelectSelectednessSetting(sel);
    }
    if (key === 'multiple' && this._tagLower === 'select' && had) {
      // true->false 经属性路径：同样保留首个选中后跑设定算法（与 IDL setter 一致）。
      const opts = selectOptionList(this);
      let seen = false;
      for (const o of opts) {
        if (o._selected) {
          if (seen) o._selected = false;
          seen = true;
        }
      }
      runSelectSelectednessSetting(this);
    }
    if (key === 'size' && this._tagLower === 'select') {
      runSelectSelectednessSetting(this);
    }
    if (key === 'value' && (this._tagLower === 'input' || this._tagLower === 'textarea'
      || this._tagLower === 'button' || this._tagLower === 'option')
      && !this._valueDirty) this._value = this._tagLower === 'textarea' ? this.textContent : undefined;
    if (key === 'id') this._notifyIdChange(oldId, null);
    if (had && (key === 'width' || key === 'height')) notifyCanvasBackingSize(this, key);
    if (had) this._enqueueDirty(key === 'style' ? (DIRTY.ATTR | DIRTY.STYLE) : DIRTY.ATTR);
    return had;
  }
  _notifyIdChange(oldId, newId) {
    const doc = this.ownerDocument;
    if (doc && typeof doc._updateIdIndex === 'function') doc._updateIdIndex(this, oldId, newId);
  }
  get id() { return this._attrs.get('id') ?? ''; }
  set id(v) { this.setAttribute('id', v == null ? '' : String(v)); }
  get className() { return this._cls.join(' '); }
  set className(v) {
    this._assignClassString(v == null ? '' : String(v));
    this._enqueueDirty(DIRTY.CLASS | DIRTY.ATTR);
  }
  setAttribute(name, value) {
    const key = this._attrKey(name);
    // M14：key 已规范化，直接走 Key 版省去二次规范化与 String 往返。
    // 单次入脏（ATTR|CLASS|STYLE 合并）替代原先 ATTR 之后再追加一次 enqueue。
    const extra = key === 'class' ? DIRTY.CLASS : (key === 'style' ? DIRTY.STYLE : 0);
    this._setAttrRawKey(key, value, extra);
  }
  getAttribute(name) {
    const key = this._attrKey(name);
    const v = this._attrs.get(key);
    return v === undefined ? null : v;
  }
  hasAttribute(name) { return this._attrs.has(this._attrKey(name)); }
  removeAttribute(name) { this._removeAttrRawKey(this._attrKey(name)); }
  get namespaceURI() { return this._svgNamespace ? _SVG_NS : _HTML_NS; }
  set namespaceURI(_v) {}
  get localName() {
    const raw = String(this._tagCanonical || this._tagLower || '');
    const ci = raw.indexOf(':');
    return ci >= 0 ? raw.slice(ci + 1) : raw;
  }
  set localName(_v) {}
  get prefix() {
    const raw = String(this._tagCanonical || this._tagLower || '');
    const ci = raw.indexOf(':');
    return ci > 0 ? raw.slice(0, ci) : null;
  }
  set prefix(_v) {}
  get content() {
    if (this._tagLower !== 'template') return undefined;
    if (this.ownerDocument && this._templateContent) {
      this._templateContent.ownerDocument = this.ownerDocument;
    }
    if (!this._templateContent) {
      const frag = new VFragment();
      if (this.ownerDocument) frag.ownerDocument = this.ownerDocument;
      const view = this;
      Object.defineProperty(frag, 'childNodes', {
        configurable: true,
        get() { return view.childNodes; },
        set(v) { view.childNodes = v; },
      });
      frag.querySelector = function (sel) { return queryOne(this, sel, false); };
      frag.querySelectorAll = function (sel) { return queryAll(this, sel, false); };
      frag.getElementsByTagName = function (tag) {
        const t = String(tag).toUpperCase();
        return makeNodeList(collectMatchingElements(this, false, (e) => t === '*' || tagUpperMatches(e, t))); // M63
      };
      frag.getElementsByTagNameNS = function (ns, localName) {
        return getElementsByTagNameNSImpl(this, false, ns, localName);
      };
      frag.getElementsByClassName = function (cls) {
        return makeNodeList(collectMatchingElements(this, false, (e) => classTokensMatch(e, cls))); // M82 round 3
      };
      this._templateContent = frag;
    }
    return this._templateContent;
  }
  set content(_v) {}
  setAttributeNS(ns, qualifiedName, value) {
    const q = qualifiedName == null ? '' : String(qualifiedName);
    if (!q) throw new TypeError('setAttributeNS: qualifiedName must not be empty');
    const n = ns == null ? '' : String(ns);
    if (n === '' || n === _HTML_NS || (this._svgNamespace && n === _SVG_NS)) {
      this.setAttribute(q, value == null ? '' : String(value));
      return;
    }
    throw new TypeError(`setAttributeNS: foreign namespace "${n}" is not supported`);
  }
  getAttributeNS(ns, localName) {
    const n = ns == null ? '' : String(ns);
    if (n === '' || n === _HTML_NS || (this._svgNamespace && n === _SVG_NS)) {
      return this.getAttribute(localName == null ? '' : String(localName));
    }
    return null;
  }
  hasAttributeNS(ns, localName) {
    const n = ns == null ? '' : String(ns);
    if (n === '' || n === _HTML_NS || (this._svgNamespace && n === _SVG_NS)) {
      return this.hasAttribute(localName == null ? '' : String(localName));
    }
    return false;
  }
  removeAttributeNS(ns, localName) {
    const n = ns == null ? '' : String(ns);
    if (n === '' || n === _HTML_NS || (this._svgNamespace && n === _SVG_NS)) {
      this.removeAttribute(localName == null ? '' : String(localName));
    }
  }
  // `form` 所有者（M689）：listed 控件的只读 form 属性；其余元素为 undefined。
  get form() { return formOwnerOf(this); }
  set form(_v) {}
  // `form.elements` (M649; M723 live stable-identity collection): listed
  // controls owned by this <form> (undefined on other elements by design);
  // `form.length` mirrors its count.
  get elements() {
    if (this._tagLower === 'form') {
      if (!this._formElementsCollection) this._formElementsCollection = createLiveFormElements(this);
      return this._formElementsCollection;
    }
    if (this._tagLower === 'fieldset') {
      // M751: fieldset.elements 为字段集后代 listed 控件的 live 集合（稳定身份，镜像 form）。
      if (!this._fieldsetElementsCollection) this._fieldsetElementsCollection = createLiveFieldsetElements(this);
      return this._fieldsetElementsCollection;
    }
    return undefined;
  }
  set elements(_v) {}
  get length() {
    if (this._tagLower === 'form') return formElementsOf(this).length;
    if (this._tagLower === 'fieldset') return fieldsetElementsOf(this).length;
    return undefined;
  }
  set length(_v) {}
  // M751: <form> 命名访问器（HTMLFormElement named getter）：按
  // HTMLFormControlsCollection 规则解析 id/name 匹配。内置属性面优先：
  // elements/length/submit/requestSubmit/reset/checkValidity/reportValidity/
  // noValidate 及反射面（action/method/.../id/name）与方法不被同名控件遮蔽；
  // 其余名称唯一匹配返回元素、多匹配返回 RadioNodeList、无匹配 undefined，
  // 与 form.elements.namedItem 同口径（namedItem 无匹配为 null，此处 undefined）。
  // 非 form 元素不走此面。
  get labels() {
    // M751: labelable 元素的标签列表（input 非 hidden/textarea/select/button）。
    // 收集规则：for=id 匹配（同树首个 id 命中本元素）、祖先 <label> 包裹、
    // 同一 <label> 的 for 指向本元素。返回 live NodeList（快照式，makeNodeList）。
    const tag = this._tagLower;
    const labelable = tag === 'textarea' || tag === 'select' || tag === 'button'
      || (tag === 'input' && inputEffectiveType(this) !== 'hidden');
    if (!labelable) return undefined;
    const out = [];
    const root = rootOfNode(this);
    const visit = (node) => {
      if (node.nodeType === 1 && node._tagLower === 'label') out.push(node);
      for (const c of node.childNodes || []) {
        if (c.nodeType === 1 || c.nodeType === 11) visit(c);
      }
    };
    if (root) visit(root);
    const filtered = out.filter((lab) => labelForElement(lab, this));
    return makeNodeList(filtered);
  }
  set labels(_v) {}
  get control() {
    // M751: <label>.control —— label 的 labeled control（for 优先，其次首个
    // labelable 后代）。非 label 元素返回 undefined（与浏览器面一致）。
    if (this._tagLower !== 'label') return undefined;
    return labeledControlOf(this);
  }
  set control(_v) {}
  toggleAttribute(name, force) {
    const key = this._attrKey(name);
    const has = this._attrs.has(key);
    const want = force === undefined ? !has : Boolean(force);
    // M14：key 已规范化，直调 Key 版省去二次规范化（与 set/removeAttribute 同口径）。
    // M14 r2：class/style 额外位与 setAttribute 同口径补回（脏记录形状可观测契约）。
    if (want && !has) {
      this._setAttrRawKey(key, '');
      if (key === 'class') this._enqueueDirty(DIRTY.CLASS);
      if (key === 'style') this._enqueueDirty(DIRTY.STYLE);
    } else if (!want && has) this._removeAttrRawKey(key);
    return want;
  }
  getAttributeNames() { return [...this._attrs.keys()]; }
  /** 调试/兼容辅助：返回 {name, value} 列表；契约属性 `attributes` 是 Map。 */
  attributesList() {
    return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
  }
  /** 契约面：attributes 为 Map<string,string> 视图（单一事实源；写入转发到 setAttribute/removeAttribute）。 */
  get attributes() {
    if (!this._attributesView) this._attributesView = createAttributesView(this);
    return this._attributesView;
  }
  // 属性反射（hidden/disabled 所有元素；value/checked/defaultValue/defaultChecked
  // 仅表单控件，M664：属性是默认值，属性 setter 置脏且不再回写属性；
  // 非表单元素读 value/checked 为 undefined，与浏览器一致）
  get hidden() { return this._hidden; }
  set hidden(v) {
    const b = Boolean(v);
    this._hidden = b;
    if (b) this._attrs.set('hidden', '');
    else this._attrs.delete('hidden');
    this._enqueueDirty(DIRTY.ATTR);
  }
  get disabled() {
    // M751: `.disabled` IDL 按规范只反射自身 disabled 内容属性；祖先
    // <fieldset disabled> 继承（legend 豁免）体现在 effective-disabled，
    // 供 :disabled/:enabled 与 willValidate 使用（见 isValidationCandidate /
    // query.mjs isDisabled），不改变本属性。
    return this._disabled;
  }
  set disabled(v) {
    const b = Boolean(v);
    this._disabled = b;
    if (b) this._attrs.set('disabled', '');
    else this._attrs.delete('disabled');
    this._enqueueDirty(DIRTY.ATTR);
  }
  get value() {
    if (this._tagLower === 'textarea') {
      if (this._valueDirty) return this._value === undefined ? '' : this._value;
      return this.textContent;
    }
    if (this._tagLower === 'input' || this._tagLower === 'button' || this._tagLower === 'option') {
      if (this._valueDirty && this._value !== undefined) return sanitizeInputValue(this, this._value);
      const a = this._attrs.get('value');
      if (a !== undefined) return this._tagLower === 'input' ? sanitizeInputValue(this, a) : a;
      if (this._value !== undefined) return this._tagLower === 'input' ? sanitizeInputValue(this, this._value) : this._value;
      return this._tagLower === 'input' ? sanitizeInputValue(this, '') : '';
    }
    return undefined;
  }
  set value(v) {
    if (this._tagLower !== 'input' && this._tagLower !== 'textarea'
      && this._tagLower !== 'button' && this._tagLower !== 'option') return;
    this._value = v == null ? '' : String(v);
    this._valueDirty = true;
    this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
  }
  get defaultValue() {
    if (this._tagLower === 'textarea') return this.textContent;
    if (this._tagLower === 'input' || this._tagLower === 'button') {
      const a = this._attrs.get('value');
      return a !== undefined ? a : '';
    }
    return undefined;
  }
  set defaultValue(v) {
    if (this._tagLower === 'textarea') {
      this.textContent = v == null ? '' : String(v);
      return;
    }
    if (this._tagLower === 'input' || this._tagLower === 'button') {
      this.setAttribute('value', v == null ? '' : String(v));
    }
  }
  get checked() {
    if (this._tagLower === 'input') return this._checkedDirty ? this._checked : this._attrs.has('checked');
    return undefined;
  }
  set checked(v) {
    if (this._tagLower !== 'input') return;
    this._checked = Boolean(v);
    this._checkedDirty = true;
    if (this._checked) enforceRadioGroupExclusivity(this);
    this._enqueueDirty(DIRTY.ATTR);
  }
  // indeterminate（M798）：仅 input 定义；checkbox/radio 以 _indeterminate 为源，
  // 其余 input 类型 setter 忽略（getter 恒 false）。非 input 元素保持 undefined
  // 面（与 valueAsNumber 同口径）；checked 置真不联动清 indeterminate（浏览器
  // 亦不联动），reset/克隆按自身状态拷贝（见 cloneNode）。
  get indeterminate() {
    if (this._tagLower !== 'input') return undefined;
    const t = inputEffectiveType(this);
    if (t !== 'checkbox' && t !== 'radio') return false;
    return this._indeterminate === true;
  }
  set indeterminate(v) {
    if (this._tagLower !== 'input') return;
    const t = inputEffectiveType(this);
    if (t !== 'checkbox' && t !== 'radio') return;
    this._indeterminate = Boolean(v);
  }
  // tabIndex（M798）：tabindex 内容属性可解析为整数时优先；否则自然可聚焦
  // 元素（a/area[href]、button/input/select/textarea 非 hidden、summary 首个、
  // iframe、audio/video[controls]、object、contenteditable=true）为 0，其余 -1。
  // setter 按 WebIDL long 截断后写回属性串。SVG 元素保持 undefined 面。
  get tabIndex() {
    if (this._svgNamespace === true) return undefined;
    const raw = this._attrs.get('tabindex');
    if (raw !== undefined) {
      const s = String(raw).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
      if (/^[+-]?\d+$/.test(s)) return Number(s);
    }
    if (isNaturallyFocusable(this)) return 0;
    return -1;
  }
  set tabIndex(v) {
    if (this._svgNamespace === true) return;
    const n = Math.trunc(Number(v));
    if (!Number.isFinite(n)) return;
    this.setAttribute('tabindex', String(n));
  }
  get defaultChecked() {
    if (this._tagLower === 'input') return this._attrs.has('checked');
    return undefined;
  }
  set defaultChecked(v) {
    if (this._tagLower !== 'input') return;
    if (Boolean(v)) this.setAttribute('checked', '');
    else this.removeAttribute('checked');
  }
  // 内容序列化
  get innerHTML() {
    const kids = this.childNodes;
    let out = '';
    for (let i = 0; i < kids.length; i++) out += serializeNode(kids[i]);
    return out;
  }
  set innerHTML(html) {
    const _tpl = templateViewOf(this);
    if (_tpl) {
      const s2 = html == null ? '' : String(html);
      const old2 = [..._tpl.childNodes];
      for (const c of old2) _tpl._detachChild(c);
      if (s2) {
        const frag2 = parseHtmlFragment(s2, { ownerDocument: this.ownerDocument, contextElement: this });
        for (const c of [...frag2.childNodes]) _tpl.appendChild(c);
      }
      this._enqueueDirty(DIRTY.CHILD_LIST | DIRTY.SUBTREE);
      return;
    }
    const s = html == null ? '' : String(html);
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
    if (s) {
      const frag = parseHtmlFragment(s, { ownerDocument: this.ownerDocument, contextElement: this });
      for (const c of [...frag.childNodes]) this.appendChild(c);
    }
    this._enqueueDirty(DIRTY.CHILD_LIST | DIRTY.SUBTREE);
  }
  get outerHTML() { return serializeNode(this); }
  set outerHTML(html) {
    const parent = this.parentNode;
    if (!parent) return;
    const contextElement = parent.nodeType === 1 ? parent : null;
    const frag = parseHtmlFragment(String(html ?? ''), { ownerDocument: this.ownerDocument, contextElement });
    const idx = parent.childNodes.indexOf(this);
    const ref = parent.childNodes[idx + 1] || null;
    parent._detachChild(this);
    for (const c of [...frag.childNodes]) parent.insertBefore(c, ref);
  }
  insertAdjacentHTML(position, html) {
    const pos = String(position).toLowerCase();
    if (pos !== 'beforebegin' && pos !== 'afterbegin' && pos !== 'beforeend' && pos !== 'afterend') {
      throw new TypeError(`insertAdjacentHTML position "${position}" is not valid`);
    }
    const s = html == null ? '' : String(html);
    if (pos === 'beforebegin' || pos === 'afterend') {
      const parent = this.parentNode;
      if (!parent) return;
      const contextElement = parent.nodeType === 1 ? parent : null;
      const kids = [...parseHtmlFragment(s, { ownerDocument: this.ownerDocument, contextElement }).childNodes];
      const ref = pos === 'beforebegin' ? this : this.nextSibling;
      for (const k of kids) parent.insertBefore(k, ref);
      return;
    }
    const kids = [...parseHtmlFragment(s, { ownerDocument: this.ownerDocument, contextElement: this }).childNodes];
    if (pos === 'afterbegin') {
      const ref = this.firstChild;
      for (const k of kids) this.insertBefore(k, ref);
    } else {
      for (const k of kids) this.appendChild(k);
    }
  }
  insertAdjacentElement(position, element) {
    const pos = String(position).toLowerCase();
    if (pos !== 'beforebegin' && pos !== 'afterbegin' && pos !== 'beforeend' && pos !== 'afterend') {
      throw new TypeError(`insertAdjacentElement position "${position}" is not valid`);
    }
    if (!element || typeof element !== 'object' || element.nodeType !== 1 || !Array.isArray(element.childNodes)) {
      throw new TypeError('insertAdjacentElement parameter 2 must be an Element');
    }
    if (pos === 'beforebegin' || pos === 'afterend') {
      const parent = this.parentNode;
      if (!parent) return null;
      const ref = pos === 'beforebegin' ? this : this.nextSibling;
      parent.insertBefore(element, ref);
      return element;
    }
    if (pos === 'afterbegin') this.insertBefore(element, this.firstChild);
    else this.appendChild(element);
    return element;
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  // 伪类状态
  _hasPseudo(name) { return this._pseudo.has(String(name)); }
  setPseudoState(name, active) {
    const key = typeof name === 'string' ? name : String(name);
    if (active && (key === 'focus' || key === 'focus-visible' || key === 'focus-within')) {
      const doc = this.ownerDocument;
      // M732: when the owner document lacks system focus, Blink keeps
      // activeElement but :focus/:focus-within/:focus-visible do not match.
      // The document's _setFocused(true) transition re-applies them to the
      // activeElement chain; clears (active=false) always go through.
      // M732 keeps M842's contract: programmatic focus() still sets
      // focus-visible unconditionally (test/air-vnode/m842-focus-pseudo.test.mjs
      // pins the initial keyboard-modality ring); only document focus gates it.
      if (doc && typeof doc.hasFocus === 'function' && doc.hasFocus() === false) return;
    }
    // M760：集合成员关系已是请求态时跳过 Set 增删（in-place，无新 Set/数组），
    // 但脏位仍按下文契约入队（外部/桥依赖无条件 PSEUDO_CLASS 清除通知）。
    if (active) {
      if (!this._pseudo.has(key)) this._pseudo.add(key);
    } else if (this._pseudo.has(key)) {
      this._pseudo.delete(key);
    }
    this._enqueueDirty(DIRTY.PSEUDO_CLASS);
  }
  // WAAPI（M901）：element.animate()/getAnimations()。getAnimations 返回运行中动画
  // （含 finished 的 fill 动画，与浏览器一致）；cancel 幂等、缺省参数不抛错，
  // 供 random-dice floater/hud 与 sheep ghost 的无 try 调用直接使用。
  animate(keyframes, options) {
    return new VAnimation(this, keyframes, options);
  }
  getAnimations() {
    const own = Array.isArray(this._animations) ? this._animations : [];
    // 自愈路径：文档级注册表里属于本元素的动画（元素数组被外部清空时）。
    const doc = this.ownerDocument;
    if (doc && Array.isArray(doc._animations)) {
      const missing = doc._animations.filter((a) => a && a._target === this && !own.includes(a));
      if (missing.length) { const merged = own.slice(); for (const m of missing) merged.push(m); return merged.filter((a) => a && (a.playState === 'running' || a.playState === 'paused' || a.playState === 'finished')); }
    }
    return own.filter((a) => a && (a.playState === 'running' || a.playState === 'paused' || a.playState === 'finished'));
  }
  // 几何（经由 document._layoutProvider；无 provider 时 getClientRects 回退单个零矩形，
  // provider 已挂但该节点无盒/返回空时 getClientRects 为空列表，getBoundingClientRect 仍为零矩形；
  // provider 调用按文档计重入深度，超 MAX_LAYOUT_READ_DEPTH 抛 LayoutReadReentryError，finally 归零）
  _layoutRect() {
    const doc = this.ownerDocument;
    const provider = doc ? doc._layoutProvider : null;
    if (!provider) return null;
    const guard = beginLayoutRead(doc);
    try {
      if (typeof provider === 'function') {
        const hit = provider(this);
        if (Array.isArray(hit)) return hit.length && hit[0] && typeof hit[0] === 'object' ? hit[0] : null;
        return hit && typeof hit === 'object' ? hit : null;
      }
      if (typeof provider === 'object') {
        const fn = typeof provider.getRect === 'function' ? provider.getRect
          : typeof provider.query === 'function' ? provider.query
            : typeof provider.getBoundingClientRect === 'function' ? provider.getBoundingClientRect
              : null;
        if (fn) {
          const hit = fn.call(provider, this);
          return hit && typeof hit === 'object' ? hit : null;
        }
        const rects = readProviderRectList(provider, this);
        if (rects && rects.length) return rects[0];
        // M901：provider 自带 boxes/rects 表（Map 或普通对象，按 nodeId/元素键）时
        // 直接查表取真实盒，供宿主在未包 getRect 时也能喂几何（Three camera fit）。
        const tableHit = readProviderRectTable(provider, this);
        if (tableHit) return tableHit;
      }
      return null;
    } finally {
      endLayoutRead(guard);
    }
  }
  /** 多矩形来源：provider getClientRects/clientRects/getRects/rects；否则回退单矩形。 */
  _layoutRects() {
    const doc = this.ownerDocument;
    const provider = doc ? doc._layoutProvider : null;
    if (!provider) return null;
    const guard = beginLayoutRead(doc);
    let raw = null;
    let fnHit = null;
    let fnCalled = false;
    try {
      raw = readProviderRectList(provider, this);
      if (raw === null && typeof provider === 'function') {
        fnHit = provider(this);
        fnCalled = true;
      }
    } finally {
      endLayoutRead(guard);
    }
    if (raw !== null) return raw.map((r) => normalizeLayoutRect(r));
    if (fnCalled) {
      if (fnHit && typeof fnHit === 'object' && typeof fnHit.length === 'number') {
        const out = [];
        for (let i = 0; i < fnHit.length; i++) {
          const item = fnHit[i];
          if (item && typeof item === 'object') out.push(normalizeLayoutRect(item));
        }
        return out;
      }
      return fnHit && typeof fnHit === 'object' ? [normalizeLayoutRect(fnHit)] : [];
    }
    const rect = this._layoutRect();
    return rect ? [normalizeLayoutRect(rect)] : [];
  }
  getBoundingClientRect() {
    const r = this._layoutRect();
    if (!r) return zeroRect();
    const n = normalizeLayoutRect(r);
    // M901：保留 provider 数组盒的 clipRect 语义在内部（hit-test 读取），
    // 公开 DOMRect 形状只含标准 8 字段（与既有测试钉一致）。
    return n;
  }
  getClientRects() {
    const rects = this._layoutRects();
    if (!rects) return makeNodeList([this.getBoundingClientRect()]);
    return makeNodeList(rects);
  }
  get offsetWidth() { return Math.round(this.getBoundingClientRect().width); }
  get offsetHeight() { return Math.round(this.getBoundingClientRect().height); }
  get clientWidth() { return Math.round(this.getBoundingClientRect().width); }
  get clientHeight() { return Math.round(this.getBoundingClientRect().height); }
  get offsetLeft() { return Math.round(this.getBoundingClientRect().left); }
  get offsetTop() { return Math.round(this.getBoundingClientRect().top); }
  get scrollWidth() { return Math.max(this.clientWidth, Math.round(this.getBoundingClientRect().width)); }
  get scrollHeight() { return Math.max(this.clientHeight, Math.round(this.getBoundingClientRect().height)); }
  get scrollLeft() { return this._scrollLeft; }
  set scrollLeft(v) {
    const n = Number(v);
    const next = Number.isFinite(n) ? n : 0;
    if (next === this._scrollLeft) return;
    this._scrollLeft = next;
    this._enqueueDirty(DIRTY.SUBTREE);
  }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) {
    const n = Number(v);
    const next = Number.isFinite(n) ? n : 0;
    if (next === this._scrollTop) return;
    this._scrollTop = next;
    this._enqueueDirty(DIRTY.SUBTREE);
  }
  // 焦点/点击
  // M842：程序化 focus()/blur() 同步 _pseudo 焦点三态（见文件头注）。祖先链
  // 与 air-input 的 elementChainOf 同口径（含自身、止于文档根元素）。
  _focusPseudoChain() {
    const out = [];
    let cur = this;
    let guard = 0;
    while (cur && cur.nodeType === 1 && guard < 100000) {
      out.push(cur);
      cur = cur.parentNode;
      guard += 1;
    }
    return out;
  }
  _syncFocusPseudo(name, active) {
    // 仅状态真正变化时写入并入队 PSEUDO_CLASS，避免重复 focus() 的脏抖动；
    // 与桥 setPseudoState 同一写入口，桥的显式覆盖可直接改写同一集合。
    if (this._hasPseudo(name) === active) return;
    this.setPseudoState(name, active);
  }
  focus() {
    const doc = this.ownerDocument;
    const prev = doc ? doc.activeElement : null;
    const chain = this._focusPseudoChain();
    if (prev && prev !== this && prev.nodeType === 1) {
      if (typeof prev._syncFocusPseudo === 'function') {
        prev._syncFocusPseudo('focus', false);
        prev._syncFocusPseudo('focus-visible', false);
      }
      // 前任祖先链上不在新链内的清 focus-within，共享祖先（body/html 等）保留。
      const nextChain = new Set(chain);
      let cur = prev;
      let guard = 0;
      while (cur && cur.nodeType === 1 && guard < 100000) {
        if (!nextChain.has(cur) && typeof cur._syncFocusPseudo === 'function') {
          cur._syncFocusPseudo('focus-within', false);
        }
        cur = cur.parentNode;
        guard += 1;
      }
    }
    if (doc) doc.activeElement = this;
    if (doc && typeof doc._noteFocusRequest === 'function') doc._noteFocusRequest(this);
    this._syncFocusPseudo('focus', true);
    this._syncFocusPseudo('focus-visible', true);
    for (const node of chain) {
      if (typeof node._syncFocusPseudo === 'function') node._syncFocusPseudo('focus-within', true);
    }
    this.dispatchEvent(new VEvent('focus', { bubbles: false }));
  }
  blur() {
    const doc = this.ownerDocument;
    const wasActive = !!(doc && doc.activeElement === this);
    const hadFocus = this._hasPseudo('focus');
    if (wasActive) doc.activeElement = doc.body || null;
    if (doc && doc._focusPseudoTarget === this) doc._focusPseudoTarget = null;
    this._syncFocusPseudo('focus', false);
    this._syncFocusPseudo('focus-visible', false);
    if (wasActive || hadFocus) {
      for (const node of this._focusPseudoChain()) {
        if (typeof node._syncFocusPseudo === 'function') node._syncFocusPseudo('focus-within', false);
      }
    }
    this.dispatchEvent(new VEvent('blur', { bubbles: false }));
  }
  click() {
    this.dispatchEvent(new VEvent('click', { bubbles: true, cancelable: true }));
  }
  // 元素级查询（不含自身，与浏览器一致）
  querySelector(selector) { return queryOne(this, selector, false); }
  querySelectorAll(selector) { return queryAll(this, selector, false); }
  getElementsByTagName(tag) {
    const t = String(tag).toUpperCase();
    return makeNodeList(collectMatchingElements(this, false, (e) => t === '*' || tagUpperMatches(e, t))); // M63
  }
  getElementsByTagNameNS(ns, localName) {
    return getElementsByTagNameNSImpl(this, false, ns, localName);
  }
  getElementsByClassName(cls) {
    return makeNodeList(collectMatchingElements(this, false, (e) => classTokensMatch(e, cls))); // M82 round 3
  }
  matches(selector) { return matchesElement(this, selector); }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.nodeType === 1 && matchesElement(cur, selector, this)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  cloneNode(deep) {
    const copy = new VElement(this._tagLower, { svgNamespace: this._svgNamespace, fixed: this._svgFixed });
    if (this._templateContent) {
      const tfrag = new VFragment();
      if (this.ownerDocument) tfrag.ownerDocument = this.ownerDocument;
      Object.defineProperty(tfrag, 'childNodes', {
        configurable: true,
        get() { return copy.childNodes; },
        set(v) { copy.childNodes = v; },
      });
      tfrag.querySelector = function (sel) { return queryOne(this, sel, false); };
      tfrag.querySelectorAll = function (sel) { return queryAll(this, sel, false); };
      tfrag.getElementsByTagName = function (tag) {
        const t = String(tag).toUpperCase();
        return makeNodeList(collectMatchingElements(this, false, (e) => t === '*' || tagUpperMatches(e, t))); // M63
      };
      tfrag.getElementsByTagNameNS = function (ns, localName) {
        return getElementsByTagNameNSImpl(this, false, ns, localName);
      };
      tfrag.getElementsByClassName = function (cls) {
        return makeNodeList(collectMatchingElements(this, false, (e) => classTokensMatch(e, cls))); // M82 round 3
      };
      copy._templateContent = tfrag;
    }
    if (this._svgNamespace && this._tagCanonical) {
      copy._tagCanonical = this._tagCanonical;
      copy.tagName = this._tagCanonical;
      copy.nodeName = this._tagCanonical;
    }
    copy._attrs = new Map(this._attrs);
    copy._cls = [...this._cls];
    copy._styleDecl._replaceEntries(this._styleDecl._entriesArray());
    copy._pseudo = new Set(this._pseudo);
    copy._svgNamespace = this._svgNamespace;
    copy._svgFixed = this._svgFixed;
    copy._value = this._value;
    copy._valueDirty = this._valueDirty;
    copy._checked = this._checked;
    copy._checkedDirty = this._checkedDirty;
    copy._indeterminate = this._indeterminate;
    copy._selected = this._selected;
    copy._selectedDirty = this._selectedDirty;
    copy._outputDefaultOverride = this._outputDefaultOverride ?? null;
    copy._customValidity = this._customValidity || '';
    copy._hidden = this._hidden;
    copy._disabled = this._disabled;
    copy._scrollTop = this._scrollTop;
    copy._scrollLeft = this._scrollLeft;
    if (this._tagLower === 'img') {
      // img 克隆保留已解码状态：自然尺寸/complete/解码句柄随克隆走（与浏览器 constructed-state 一致）。
      copy._naturalWidth = this._naturalWidth;
      copy._naturalHeight = this._naturalHeight;
      copy._imgComplete = this._imgComplete;
      copy._imgLoadedOnce = this._imgLoadedOnce;
      copy._imgLastSrc = this._imgLastSrc;
      copy._decodedImage = this._decodedImage;
    }
    copy.ownerDocument = this.ownerDocument;
    if (deep) for (const c of this.childNodes) linkChild(copy, c.cloneNode(true));
    return copy;
  }
}

installEventHandlerProperties(VElement.prototype);
