/**
 * VNode/VElement/VText/VComment/VFragment 核心类。
 *
 * 关键设计：
 * - 脏通知走 ownerDocument 的入队口（见 document.mjs 的 _enqueueDirty），
 *   本文件只产出掩码并委托，不重复实现队列逻辑；
 * - id 索引由 document 维护，节点侧只在 setAttribute('id') / id setter 时
 *   通知 document 更新索引（见 _notifyIdChange）；
 * - className/classList、dataset、style 全部以 `_attrs` 为单一事实源：
 *   style 声明变更会回写 `_attrs['style']`（不反向重解析、不循环），
 *   `attributes` 暴露 Map<string,string> 视图（读取直通 `_attrs`，写入转发到
 *   setAttribute/removeAttribute，与 vnode-contract 一致）；
 * - HTML/SVG 命名空间在元素创建/解析时固定（`createElementNS`、SVG 解析上下文、
 *   `<svg>` 根），`createElement` 创建的未固定子树挂入固定 SVG 元素时整棵采用 SVG
 *   身份并规范化属性键；SVG 元素保留规范标签大小写与 camelCase 属性键，不随父节点变化；
 * - 通用 VElement 不暴露非标准 `.text` getter（文本语义只用 textContent/innerText；
 *   VText/VComment 用 data/nodeValue），避免被下游布局模块误判为文本节点；
 * - 跨文档移动节点时整棵子树 adopt 到新 ownerDocument 并从旧文档注销 id 索引；
 * - 几何经 document._layoutProvider（函数或 {getRect}/{query}/{getClientRects} 对象）
 *   读取，支持 left/top/right/bottom 推导 width/height；getClientRects 返回带
 *   item()/length 的数组式矩形列表（未挂 provider 时回退一个零矩形）；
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
 * - void 元素可经 DOM 挂载子节点（容错、与 Parsed void 相同）：`appendChild` 等不
 *   拒绝；但序列化改为保留可见子内容（`<br>x</br>`）而非静默丢弃，`outerHTML`/
 *   `innerHTML` 不再丢失刚插入的文本/元素子节点（M599 G11 文档化容错；
 *   静态 HTML 解析的 void 子内容仍由解析器规则决定）。
 */
import { DIRTY } from '../air-contracts/index.mjs';
import {
  validateClassToken, parseClassList, datasetKeyToAttrKey, attrKeyToDatasetKey, canonicalAttrName, canonicalSvgTagName,
  ASCII_WHITESPACE_RE,
} from './helpers.mjs';
import { createStyleDeclaration, parseStyleTextToEntries } from './style.mjs';
import { SVG_NS as _SVG_NS, HTML_NS as _HTML_NS } from './helpers.mjs';
import {
  addListener, removeListener, dispatchTo, VEvent, installEventHandlerProperties,
} from './events.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { serializeNode } from './serialize.mjs';
import { queryAll, queryOne, matchesElement, collectElements, makeNodeList } from './query.mjs';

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

/** 内部的树结构变更登记（父子双向）。所有公开 insert/remove 都走这里。 */
function linkChild(parent, child, index) {
  child.parentNode = parent;
  if (index === undefined || index === null || index >= parent.childNodes.length) {
    parent.childNodes.push(child);
  } else {
    parent.childNodes.splice(Math.max(0, index), 0, child);
  }
}
function unlinkChild(parent, child) {
  const i = parent.childNodes.indexOf(child);
  if (i >= 0) parent.childNodes.splice(i, 1);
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
 * loader 抛错/拒绝或结果非法时清在途登记、置 _imgComplete=false 并 dispatch 'error'
 * 事件（事件对象带 `error` 字段），且不保留「已加载」标记——之后同 src 再次赋值会
 * 真正重试。无 loader 且无缓存命中时仅重置未完成态、不触发事件（既有无-loader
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
    el._imgComplete = false;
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
    return makeNodeList(this.childNodes.filter((c) => c.nodeType === 1));
  }
  get childElementCount() { return this.childNodes.reduce((n, c) => n + (c.nodeType === 1 ? 1 : 0), 0); }
  get firstElementChild() {
    for (const c of this.childNodes) if (c.nodeType === 1) return c;
    return null;
  }
  get lastElementChild() {
    for (let i = this.childNodes.length - 1; i >= 0; i--) if (this.childNodes[i].nodeType === 1) return this.childNodes[i];
    return null;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8 || this.nodeType === 4) return this.data ?? '';
    let out = '';
    for (const c of this.childNodes) {
      if (c.nodeType === 3 || c.nodeType === 4) out += c.data ?? '';
      else if (c.nodeType === 1 || c.nodeType === 11) out += c.textContent;
    }
    return out;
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
    if (this.childNodes.length === 1 && this.childNodes[0].nodeType === 3 && (this.childNodes[0].data ?? '') === v) return;
    if (this.childNodes.length === 0 && v === '') return;
    // 元素/文档/片段：替换全部子节点为单个文本节点（空串则清空）。
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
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
    // 简化版：仅覆盖 self/ancestor/descendant/无关四种常见情形。
    if (!other || typeof other !== 'object') return 0;
    if (other === this) return 1;
    if (this.contains(other)) return 20; // CONTAINED_BY | FOLLOWING
    if (other && typeof other.contains === 'function' && other.contains(this)) return 10; // CONTAINS | PRECEDING
    return 0;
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
      copy._checked = this._checked;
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
    const doc = this.ownerDocument;
    if (doc && typeof doc._enqueueDirty === 'function') doc._enqueueDirty(this, mask);
  }
  _notifyRemovedFromTree() {
    const doc = this.ownerDocument;
    if (doc && typeof doc._unregisterSubtree === 'function') doc._unregisterSubtree(this);
  }
  _notifyInsertedIntoTree() {
    const doc = this.ownerDocument;
    if (doc && typeof doc._registerSubtree === 'function') doc._registerSubtree(this);
  }
  _detachChild(child) {
    unlinkChild(this, child);
    child._notifyRemovedFromTree();
    this._enqueueDirty(DIRTY.CHILD_LIST | DIRTY.REMOVE);
  }
  _afterChildInsert(child) {
    child._notifyInsertedIntoTree();
    this._enqueueDirty(DIRTY.CHILD_LIST);
  }
  appendChild(node) {
    assertNodeArg(node, 'appendChild argument');
    const _tpl = templateViewOf(this);
    if (_tpl) return _tpl.appendChild(node);
    if (node.nodeType === 11) {
      const kids = [...node.childNodes];
      for (const k of kids) this.appendChild(k);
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
    if (!this.childNodes.includes(ref)) throw new TypeError('reference node is not a child of this node');
    if (node.nodeType === 11) {
      const kids = [...node.childNodes];
      for (const k of kids) this.insertBefore(k, ref);
      return node;
    }
    if (isAncestor(node, this)) throw new TypeError('cannot insert an ancestor into its own descendant');
    const targetDoc = this.nodeType === 9 ? this : this.ownerDocument;
    const wasChild = node.parentNode === this;
    if (node.parentNode) node.parentNode._detachChild(node);
    adoptForInsert(node, targetDoc);
    let idx = this.childNodes.indexOf(ref);
    if (wasChild) idx = this.childNodes.indexOf(ref);
    linkChild(this, node, idx);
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
    return makeNodeList(collectElements(this, false).filter((e) => t === '*' || String(e.tagName).toUpperCase() === t));
  }
  getElementsByTagNameNS(ns, localName) {
    return getElementsByTagNameNSImpl(this, false, ns, localName);
  }
  getElementsByClassName(cls) {
    const tokens = String(cls).split(/[\t\n\f\r ]+/).filter(Boolean);
    if (!tokens.length) return makeNodeList([]);
    return makeNodeList(collectElements(this, false).filter((e) => tokens.every((t) => e.classList.contains(t))));
  }
}

// Listed form controls (M649): descendants owned by a <form> ancestor.
// `form` attribute association and fieldset/legend disabling are not modelled.
const FORM_LISTED_TAGS = new Set(['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea']);
export function formElementsOf(formEl) {
  const out = [];
  if (!formEl || formEl.nodeType !== 1) return makeNodeList(out);
  const walk = (node) => {
    for (const c of node.childNodes || []) {
      if (c.nodeType !== 1) {
        if (c.nodeType === 11) walk(c);
        continue;
      }
      if (FORM_LISTED_TAGS.has(c._tagLower) && (c._tagLower !== 'fieldset' || c !== formEl)) {
        // Nearest owner form wins; a nested form's controls are not ours.
        let owner = c.parentNode;
        while (owner && !(owner.nodeType === 1 && owner._tagLower === 'form')) owner = owner.parentNode;
        if (owner === formEl) out.push(c);
      }
      walk(c);
    }
  };
  walk(formEl);
  return makeNodeList(out);
}

/** Shared getElementsByTagNameNS walk (element/document/fragment scopes, M633). */
export function getElementsByTagNameNSImpl(root, includeRoot, ns, localName) {
  const n = ns == null ? '' : String(ns);
  const ln = localName == null ? '' : String(localName);
  const wantLocal = ln === '*' ? '*' : ln.toLowerCase();
  return makeNodeList(collectElements(root, includeRoot).filter((e) => {
    const elNs = e.namespaceURI ?? '';
    if (n !== '' && elNs !== n) return false;
    if (wantLocal === '*') return true;
    const local = String(e.localName ?? e._tagLower ?? '').toLowerCase();
    return local === wantLocal;
  }));
}

/** dataset 代理：驼峰键 <-> data-kebab 属性双向映射。 */
function createDataset(el) {
  return new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const attr = 'data-' + datasetKeyToAttrKey(prop);
      const v = el.getAttribute(attr);
      return v === null ? undefined : v;
    },
    set(_t, prop, value) {
      if (typeof prop !== 'string') return true;
      el.setAttribute('data-' + datasetKeyToAttrKey(prop), String(value));
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop !== 'string') return true;
      el.removeAttribute('data-' + datasetKeyToAttrKey(prop));
      return true;
    },
    has(_t, prop) {
      if (typeof prop !== 'string') return false;
      return el.hasAttribute('data-' + datasetKeyToAttrKey(prop));
    },
    ownKeys() {
      const keys = [];
      for (const name of el._attrs.keys()) {
        if (name.startsWith('data-')) keys.push(attrKeyToDatasetKey(name));
      }
      return keys;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const attr = 'data-' + datasetKeyToAttrKey(prop);
      if (!el.hasAttribute(attr)) return undefined;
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
    this._checked = false;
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
        const n = Number(i);
        if (!Number.isInteger(n) || n < 0 || n >= self._cls.length) return null;
        return self._cls[n];
      },
      contains(t) { return self._cls.includes(String(t)); },
      add(...tokens) {
        let changed = false;
        for (const t of tokens) {
          const tok = validateClassToken(t);
          if (!self._cls.includes(tok)) { self._cls.push(tok); changed = true; }
        }
        if (changed) self._syncClassAttr(DIRTY.CLASS);
      },
      remove(...tokens) {
        let changed = false;
        for (const t of tokens) {
          const tok = validateClassToken(t);
          const i = self._cls.indexOf(tok);
          if (i >= 0) { self._cls.splice(i, 1); changed = true; }
        }
        if (changed) self._syncClassAttr(DIRTY.CLASS);
      },
      toggle(token, force) {
        const tok = validateClassToken(token);
        const has = self._cls.includes(tok);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) { self._cls.push(tok); self._syncClassAttr(DIRTY.CLASS); }
        else if (!want && has) { self._cls.splice(self._cls.indexOf(tok), 1); self._syncClassAttr(DIRTY.CLASS); }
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
        self._cls = parseClassList(v == null ? '' : String(v));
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
    if (lower === 'img') installImageSurface(this);
    else if (lower === 'canvas') installCanvasSurface(this);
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
  _syncClassAttr(mask) {
    // 浏览器语义：classList 清空后 class="" 属性仍保留。
    this._attrs.set('class', this._cls.join(' '));
    this._enqueueDirty(mask | DIRTY.ATTR);
  }
  _setAttrRaw(name, value) {
    const key = this._attrKey(name);
    const val = value == null ? '' : String(value);
    const oldId = key === 'id' ? (this._attrs.get('id') ?? null) : null;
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
      this._cls = parseClassList(val);
      this._attrs.set('class', this._cls.join(' '));
    }
    if (key === 'style') {
      this._styleAttrSyncing = true;
      try {
        this._styleDecl._replaceEntries(parseStyleTextToEntries(val));
        const normalized = this._styleDecl.cssText;
        if (normalized !== val) this._attrs.set('style', normalized);
      } finally {
        this._styleAttrSyncing = false;
      }
    }
    if (key === 'value') this._value = val;
    if (key === 'checked') this._checked = true;
    if (key === 'disabled') this._disabled = true;
    if (key === 'hidden') this._hidden = true;
    if (key === 'id') this._notifyIdChange(oldId, val || null);
    this._enqueueDirty(DIRTY.ATTR);
  }
  _removeAttrRaw(name) {
    const key = this._attrKey(name);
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
    if (key === 'class') this._cls = [];
    if (key === 'style') {
      this._styleAttrSyncing = true;
      try { this._styleDecl._replaceEntries([]); } finally { this._styleAttrSyncing = false; }
    }
    if (key === 'checked') this._checked = false;
    if (key === 'disabled') this._disabled = false;
    if (key === 'hidden') this._hidden = false;
    if (key === 'value') this._value = undefined;
    if (key === 'id') this._notifyIdChange(oldId, null);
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
    const s = v == null ? '' : String(v);
    this._cls = parseClassList(s);
    this._attrs.set('class', this._cls.join(' '));
    this._enqueueDirty(DIRTY.CLASS | DIRTY.ATTR);
  }
  setAttribute(name, value) {
    const key = this._attrKey(name);
    this._setAttrRaw(key, value == null ? '' : String(value));
    if (key === 'class') this._enqueueDirty(DIRTY.CLASS);
    if (key === 'style') this._enqueueDirty(DIRTY.STYLE);
  }
  getAttribute(name) {
    const key = this._attrKey(name);
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  hasAttribute(name) { return this._attrs.has(this._attrKey(name)); }
  removeAttribute(name) { this._removeAttrRaw(name); }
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
        return makeNodeList(collectElements(this, false).filter((e) => t === '*' || String(e.tagName).toUpperCase() === t));
      };
      frag.getElementsByTagNameNS = function (ns, localName) {
        return getElementsByTagNameNSImpl(this, false, ns, localName);
      };
      frag.getElementsByClassName = function (cls) {
        const tokens = String(cls).split(/[\t\n\f\r ]+/).filter(Boolean);
        if (!tokens.length) return makeNodeList([]);
        return makeNodeList(collectElements(this, false).filter((e) => tokens.every((x) => e.classList.contains(x))));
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
  // `form.elements` (M649): listed controls owned by this <form> (undefined
  // on other elements by design); `form.length` mirrors its count.
  get elements() {
    if (this._tagLower !== 'form') return undefined;
    return formElementsOf(this);
  }
  set elements(_v) {}
  get length() {
    if (this._tagLower !== 'form') return undefined;
    return formElementsOf(this).length;
  }
  set length(_v) {}
  toggleAttribute(name, force) {
    const key = this._attrKey(name);
    const has = this._attrs.has(key);
    const want = force === undefined ? !has : Boolean(force);
    if (want && !has) this.setAttribute(key, '');
    else if (!want && has) this.removeAttribute(key);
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
  // 属性反射（hidden/disabled/value/checked）
  get hidden() { return this._hidden; }
  set hidden(v) {
    const b = Boolean(v);
    this._hidden = b;
    if (b) this._attrs.set('hidden', '');
    else this._attrs.delete('hidden');
    this._enqueueDirty(DIRTY.ATTR);
  }
  get disabled() { return this._disabled; }
  set disabled(v) {
    const b = Boolean(v);
    this._disabled = b;
    if (b) this._attrs.set('disabled', '');
    else this._attrs.delete('disabled');
    this._enqueueDirty(DIRTY.ATTR);
  }
  get value() {
    if (this._value !== undefined) return this._value;
    const a = this._attrs.get('value');
    return a !== undefined ? a : '';
  }
  set value(v) {
    this._value = v == null ? '' : String(v);
    if (this._attrs.has('value') || this._value !== '') this._attrs.set('value', this._value);
    this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
  }
  get checked() { return this._checked; }
  set checked(v) {
    this._checked = Boolean(v);
    if (this._checked) this._attrs.set('checked', '');
    else this._attrs.delete('checked');
    this._enqueueDirty(DIRTY.ATTR);
  }
  // 内容序列化
  get innerHTML() {
    return this.childNodes.map((c) => serializeNode(c)).join('');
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
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  // 伪类状态
  _hasPseudo(name) { return this._pseudo.has(String(name)); }
  setPseudoState(name, active) {
    const key = String(name);
    if (active) this._pseudo.add(key);
    else this._pseudo.delete(key);
    this._enqueueDirty(DIRTY.PSEUDO_CLASS);
  }
  // 几何（经由 document._layoutProvider；无 provider 时 getClientRects 回退单个零矩形，
  // provider 已挂但该节点无盒/返回空时 getClientRects 为空列表，getBoundingClientRect 仍为零矩形）
  _layoutRect() {
    const doc = this.ownerDocument;
    const provider = doc ? doc._layoutProvider : null;
    if (!provider) return null;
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
    }
    return null;
  }
  /** 多矩形来源：provider getClientRects/clientRects/getRects/rects；否则回退单矩形。 */
  _layoutRects() {
    const doc = this.ownerDocument;
    const provider = doc ? doc._layoutProvider : null;
    if (!provider) return null;
    const raw = readProviderRectList(provider, this);
    if (raw !== null) return raw.map((r) => normalizeLayoutRect(r));
    if (typeof provider === 'function') {
      const hit = provider(this);
      if (hit && typeof hit === 'object' && typeof hit.length === 'number') {
        const out = [];
        for (let i = 0; i < hit.length; i++) {
          const item = hit[i];
          if (item && typeof item === 'object') out.push(normalizeLayoutRect(item));
        }
        return out;
      }
      return hit && typeof hit === 'object' ? [normalizeLayoutRect(hit)] : [];
    }
    const rect = this._layoutRect();
    return rect ? [normalizeLayoutRect(rect)] : [];
  }
  getBoundingClientRect() {
    const r = this._layoutRect();
    if (!r) return zeroRect();
    return normalizeLayoutRect(r);
  }
  getClientRects() {
    const rects = this._layoutRects();
    if (!rects) return makeNodeList([this.getBoundingClientRect()]);
    return makeNodeList(rects);
  }
  get offsetWidth() { return this.getBoundingClientRect().width; }
  get offsetHeight() { return this.getBoundingClientRect().height; }
  get clientWidth() { return this.getBoundingClientRect().width; }
  get clientHeight() { return this.getBoundingClientRect().height; }
  get offsetLeft() { return this.getBoundingClientRect().left; }
  get offsetTop() { return this.getBoundingClientRect().top; }
  get scrollWidth() { return this.getBoundingClientRect().width; }
  get scrollHeight() { return this.getBoundingClientRect().height; }
  get scrollLeft() { return this._scrollLeft; }
  set scrollLeft(v) { const n = Number(v); this._scrollLeft = Number.isFinite(n) ? n : 0; }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) { const n = Number(v); this._scrollTop = Number.isFinite(n) ? n : 0; }
  // 焦点/点击
  focus() {
    const doc = this.ownerDocument;
    if (doc) doc.activeElement = this;
    this.dispatchEvent(new VEvent('focus', { bubbles: false }));
  }
  blur() {
    const doc = this.ownerDocument;
    if (doc && doc.activeElement === this) doc.activeElement = doc.body || null;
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
    return makeNodeList(collectElements(this, false).filter((e) => t === '*' || String(e.tagName).toUpperCase() === t));
  }
  getElementsByTagNameNS(ns, localName) {
    return getElementsByTagNameNSImpl(this, false, ns, localName);
  }
  getElementsByClassName(cls) {
    const tokens = String(cls).split(/[\t\n\f\r ]+/).filter(Boolean);
    if (!tokens.length) return makeNodeList([]);
    return makeNodeList(collectElements(this, false).filter((e) => tokens.every((t) => e.classList.contains(t))));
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
        return makeNodeList(collectElements(this, false).filter((e) => t === '*' || String(e.tagName).toUpperCase() === t));
      };
      tfrag.getElementsByTagNameNS = function (ns, localName) {
        return getElementsByTagNameNSImpl(this, false, ns, localName);
      };
      tfrag.getElementsByClassName = function (cls) {
        const tokens = String(cls).split(/[\t\n\f\r ]+/).filter(Boolean);
        if (!tokens.length) return makeNodeList([]);
        return makeNodeList(collectElements(this, false).filter((e) => tokens.every((x) => e.classList.contains(x))));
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
    copy._checked = this._checked;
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
