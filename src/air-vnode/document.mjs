/**
 * VirtualDocument：纯 JS 文档根 + 脏队列 + id 索引 + 查询入口。
 * 浏览器/wx 能力（布局、defaultView、帧调度、canvas 后端）全部经注入字段
 * `_layoutProvider` / `defaultView` / `_frameScheduler` / `_platform` / `_canvasBackend`
 * 读取，本文件不访问任何宿主全局标识符。
 *
 * currentScript（M768）：document.currentScript 只读 getter，返回当前正在执行的
 * <script> 元素，无脚本执行时为 null（规范 Document.currentScript）。宿主执行
 * 脚本时用 withCurrentScript(el, fn) 包裹求值（栈式：嵌套推入/弹出、异常与
 * 异步在途均在 finally 恢复、非 script 元素归一化为 null、跨文档入栈拒绝），
 * 或用 enterScript(el)/exitScript(el) 成对手动入栈/出栈（出栈不匹配时抛错）。
 * withCurrentScript 的 settle（同步返回/抛错/thenable 结算）按身份摘除自身帧
 * （lastIndexOf+splice），容忍乱序 settle 与 fn 内手动 exitScript——值/错误身份
 * 不被栈错掩盖；手动 exitScript 保持严格 LIFO 语义不变。
 * _currentScriptStack 为内部栈、_currentScript 为内部当前值（只读面勿直写）。
 *
 * 文档面安全默认：hidden=false、visibilityState='visible'、fullscreenElement=null、
 * fullscreenEnabled=true、hasFocus()=true、requestFullscreen()/exitFullscreen() 返回
 * resolved Promise（exitFullscreen 同步清空 fullscreenElement）、fonts 为 Set-like 桩
 * （add/delete/has/clear/forEach/size + ready/status/check/load，不触达宿主字体系统）。
 * setCanvasBackend(backend) / options.canvasBackend 注入 canvas 后端钩子，契约见 nodes.mjs
 * 的 installCanvasSurface 注释：getContext(canvasEl, kind, attrs) / toDataURL(canvasEl, type, quality)，
 * 默认 null；无后端时 canvas.getContext 返回 null、canvas.toDataURL 返回 'data:,'。
 *
 * 图片加载（M559）：setImageLoader(loader) / options.imageLoader 或直接赋值
 * `doc._imageLoader` 注入图片解码钩子（契约见 nodes.mjs 的 installImageSurface 注释：
 * `load(src, img)` 返回或 resolve `{ image?, width, height }`）。img 的 src 变更会同步
 * 经 loader 解码、更新 complete/naturalWidth/naturalHeight、触发 load/error 事件并标脏；
 * loader 缺失或不可用时图片保持未完成态且不触发事件。解码结果按 src 缓存，文档级
 * `getDecodedImage(src)` / `getDecodedImageFor(img)` 供 assembly resourceMap 按 src 或
 * img 节点取回（也查 `_imageCache`）。
 *
 * 脏批次契约（对应 air-contracts/vnode-contract.mjs 的 onDirtyBatch）：
 * - `_enqueueDirty` 用 Map<node, record> + 保序数组 O(1) 合并（首次出现顺序）；
 * - `onDirtyBatch(cb)` 订阅合并脏批次，返回取消订阅函数；
 * - `flushDirtyBatch()` 默认「取走批次并投递订阅者」（可传 `{notify:false}` 只同步拉取），
 *   `deliverDirtyBatch()` / `notifyDirtySubscribers()` 是同一语义的契约投递入口；
 * - 重入安全：订阅者回调执行期间再次产生的脏记录只入队，绝不在同一调用栈重入回调；
 *   回调内再次调用投递入口直接返回 []，变更留给下一批次；
 * - 帧调度：若注入了帧调度器（`setFrameScheduler` / `_platform.requestFrame` /
 *   `defaultView.requestAnimationFrame` 兼容对象），有订阅者且产生脏记录时自动按帧投递，
 *   回调内产生的变更在下一帧合并交付。
 *
 * selector 支持范围见 query.mjs（状态伪类、属性运算符、an+b；语法错误抛
 * SelectorSyntaxError，合法但未实现的伪类不抛错并按不匹配处理）。
 *
 * 文档元素命中查询（M924/M233）：`elementFromPoint(x, y)` / `elementsFromPoint(x, y)`
 * 按 CSSOM View 语义工作，坐标为视口 CSS px（与 getBoundingClientRect 同一
 * 空间）；命中计算走统一核心 `air_hit_*` 命名空间适配器
 *（`src/air-input/hit-core-adapter.mjs`，core ABI v2，CAP_HIT_TEST），核心经
 * `setHitCoreProvider(core | () => core)` 注入（web boot 按需解析 `boot.core`）；
 * 几何经各节点 `_layoutRect()` / `_layoutProvider` 与样式（StyleRecord v2/v1
 * 或行内 style）由 `hit1-pack.mjs` 打包。未注入核心时 fail-closed：越界/
 * 非有限返回 null/[]，无核心亦返回 null/[] 且不抛错。旧 JS 命中 oracle 模块
 * 已退役（air-vnode 的再导出模块亦于 M274 退役）；生产命中测试仅走 Rust
 * `air_hit_*` 经 hit-core-adapter.mjs。视口尺寸读取使用 `./helpers.mjs` 的
 * `readViewportSize`。
 *
 * 选择器查询（M451）：querySelector/querySelectorAll/matches/closest 经
 * `setQueryCoreProvider(core | () => core)` 注入统一核心 selector-query 适配器
 * （`query-core-adapter.mjs`）；无 query 导出时回退 `query.mjs` 的 JS 匹配器
 * oracle，ABI 不匹配则 fail-closed 抛 QueryCoreAdapterError。M497：同一
 * provider 句柄同时缓存内核选择器解析器（`_querySelectorParserFor`），绑定
 * 路径的选择器解析由 Rust 选择器解析器（dialect 1）产出。M529：
 * `getQueryCoreProvider()` 返回当前 provider；provider 函数抛出的异常按
 * fail-closed 原样抛出（不回退 JS 匹配器），provider 返回 null/非对象才回退。
 */
import { DIRTY, DIRTY_MASK, mergeDirtyMask } from '../air-contracts/vnode-contract.mjs';
import { VNode, VElement, VText, VComment, VFragment, VCDataSection, adoptInto, formElementsOf } from './nodes.mjs';
import { VEvent, EVENT_PHASE, installEventHandlerProperties } from './events.mjs';
import { queryAll, queryOne, collectElements, collectMatchingElements, makeNodeList, hasAttrFastOk } from './query.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { serializeNode } from './serialize.mjs';
import { SVG_NS, compareTreeOrder, classTokensMatch, tagUpperMatches, readViewportSize } from './helpers.mjs';
import { createHitCoreAdapter } from '../air-input/hit-core-adapter.mjs';
import { createQueryCoreAdapter } from './query-core-adapter.mjs';

/** WebIDL double 转换：Number(v)；抛错的 valueOf/Symbol.toPrimitive 一律降级为 NaN。 */
function coerceDouble(value) {
  try { return Number(value); } catch { return NaN; }
}

/** InvalidCharacterError 抛出：宿主有 DOMException 时用之，否则退化为同名 Error（wx 等无 DOMException 全局的环境）。 */
function throwInvalidCharacterError(apiName, name) {
  const message = `Failed to execute '${apiName}' on 'Document': The string '${name}' is not a valid element name.`;
  const HostDOMException = typeof DOMException === 'function' ? DOMException : undefined;
  if (typeof HostDOMException === 'function') throw new HostDOMException(message, 'InvalidCharacterError');
  const err = new Error(message);
  err.name = 'InvalidCharacterError';
  throw err;
}

/**
 * 解码结果归一化（与 nodes.mjs 的 normalizeDecodedImage 同口径）：{ image, width, height, src }。
 * 解码结果没有 image 句柄时以结果对象本身为句柄（宿主预解码的原始句柄如 ImageBitmap
 * 自带 width/height，归一化后 image 即该句柄本身，不会是 null）。
 */
function normalizedDecodedEntry(src, decoded) {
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

/** document.fonts 的纯 JS Set-like 桩（不访问宿主字体系统）。 */
function createFontFaceSet() {
  const faces = new Set();
  const api = {
    add(face) { faces.add(face); return api; },
    delete(face) { return faces.delete(face); },
    has(face) { return faces.has(face); },
    clear() { faces.clear(); },
    forEach(cb, thisArg) {
      if (typeof cb !== 'function') throw new TypeError('fonts.forEach requires a function');
      faces.forEach((face) => cb.call(thisArg, face, face, api));
    },
    get size() { return faces.size; },
    [Symbol.iterator]() { return faces.values(); },
    status: 'loaded',
    ready: Promise.resolve(),
    check() { return true; },
    load() { return Promise.resolve([]); },
  };
  return api;
}

export class VirtualDocument extends VNode {
  constructor(defaultView = null, options = null) {
    super(9, '#document');
    this.nodeName = '#document';
    this._idIndex = new Map();
    this._dirtyOrder = []; // 首次出现顺序的节点（热路径不构造 {node, mask} 记录对象）
    this._dirtyIndex = new Map(); // node -> mask 数字（O(1) 合并）
    this._dirtyRecordsView = null; // _dirtyRecords 兼容视图：读时延迟物化，同一脏状态内复用
    this._dirtySubscribers = new Set();
    this._delivering = false;
    this._deliveryScheduled = false;
    this._inScheduleCall = false;
    this._frameScheduler = null;
    this._platform = null;
    this._eventErrorHandler = null;
    this._layoutProvider = null;
    this._hitCoreProvider = null;
    this._hitCoreAdapter = null;
    this._hitCoreAdapterSource = null;
    this._queryCoreProvider = null;
    this._queryCoreAdapter = null;
    this._queryCoreAdapterSource = null;
    this._querySelectorParser = null;
    this._querySelectorParserSource = null;
    this._querySelectorParserError = null;
    this._animations = [];
    this._animationClock = null;
    this._canvasBackend = null;
    this._imageLoader = null;
    this._imageCache = new Map();
    this._imageInflight = new Map();
    this._hidden = false;
    this._visibilityState = 'visible';
    this._hasFocus = true;
    this._focusPseudoTarget = null;
    this._currentScriptStack = [];
    this._currentScript = null;
    this.fonts = createFontFaceSet();
    this.fullscreenElement = null;
    this.fullscreenEnabled = true;
    this.defaultView = defaultView;
    this.activeElement = null;
    this.documentElement = null;
    this.head = null;
    this.body = null;
    this.readyState = 'complete';
    if (options && typeof options === 'object') {
      if (options.frameScheduler) this._frameScheduler = options.frameScheduler;
      if (options.platform) this._platform = options.platform;
      if (options.canvasBackend !== undefined) this.setCanvasBackend(options.canvasBackend);
      if (options.imageLoader !== undefined) this.setImageLoader(options.imageLoader);
      if (typeof options.hasFocus === 'boolean') this._hasFocus = options.hasFocus;
    }
    // 骨架：html > head + body（建完后清空脏队列，初始骨架不计入脏批次）。
    const html = this.createElement('html');
    const head = this.createElement('head');
    const body = this.createElement('body');
    html.appendChild(head);
    html.appendChild(body);
    this.appendChild(html);
    this.documentElement = html;
    this.head = head;
    this.body = body;
    this.activeElement = body;
    this._clearDirty();
  }
  get nodeTypeName() { return 'DOCUMENT_NODE'; }
  // ---- currentScript（M768）：宿主脚本执行栈，见文件头注 ----
  get currentScript() {
    if (!this._currentScriptStack) this._currentScriptStack = [];
    return this._currentScriptStack.length ? this._currentScriptStack[this._currentScriptStack.length - 1] : null;
  }
  set currentScript(_value) {}
  _acceptedCurrentScript(el) {
    if (!el || typeof el !== 'object' || el.nodeType !== 1 || el._tagLower !== 'script' || el._svgNamespace === true) return null;
    if (el.ownerDocument !== null && el.ownerDocument !== undefined && el.ownerDocument !== this) {
      throw new TypeError('currentScript element belongs to a different document');
    }
    return el;
  }
  _syncCurrentScript() {
    this._currentScript = this.currentScript;
    return this._currentScript;
  }
  enterScript(el) {
    if (!this._currentScriptStack) this._currentScriptStack = [];
    const accepted = this._acceptedCurrentScript(el);
    this._currentScriptStack.push(accepted);
    return this._syncCurrentScript();
  }
  exitScript(el) {
    if (!this._currentScriptStack) this._currentScriptStack = [];
    const accepted = this._acceptedCurrentScript(el);
    const stack = this._currentScriptStack;
    if (!stack.length || stack[stack.length - 1] !== accepted) {
      throw new TypeError('exitScript element does not match the current script on the stack');
    }
    stack.pop();
    return this._syncCurrentScript();
  }
  /** Remove this wrapper's own topmost frame (if still present), then resync. */
  _removeOwnCurrentScriptFrame(accepted) {
    if (!this._currentScriptStack) this._currentScriptStack = [];
    const stack = this._currentScriptStack;
    const idx = stack.lastIndexOf(accepted);
    if (idx >= 0) stack.splice(idx, 1);
    return this._syncCurrentScript();
  }
  withCurrentScript(el, fn) {
    if (typeof fn !== 'function') throw new TypeError('withCurrentScript requires a function');
    const accepted = this._acceptedCurrentScript(el);
    this.enterScript(accepted);
    try {
      const result = fn();
      if (result && typeof result.then === 'function') {
        return result.then(
          (value) => { this._removeOwnCurrentScriptFrame(accepted); return value; },
          (err) => { this._removeOwnCurrentScriptFrame(accepted); throw err; },
        );
      }
      this._removeOwnCurrentScriptFrame(accepted);
      return result;
    } catch (err) {
      this._removeOwnCurrentScriptFrame(accepted);
      throw err;
    }
  }
  // ---- 工厂 ----
  createElement(tag) {
    // DOM 规范：qualifiedName 必须是非空的合法名（空串/缺失/含空格等非法名抛
    // InvalidCharacterError）。VElement 对空 tag 会回退 'div'，故在此先行拒绝，
    // 避免 createElement() 悄悄变成 <div>。
    const name = tag == null ? '' : String(tag);
    if (!name || /[\t\n\f\r />]/.test(name)) {
      throwInvalidCharacterError('createElement', name);
    }
    const el = new VElement(name);
    el.ownerDocument = this;
    return el;
  }
  createElementNS(ns, tag) {
    const rawTag = tag == null ? '' : String(tag);
    if (!rawTag || /[\t\n\f\r />]/.test(rawTag)) {
      throwInvalidCharacterError('createElementNS', rawTag);
    }
    const namespace = ns == null ? '' : String(ns).trim();
    const isSvg = namespace === SVG_NS;
    const el = isSvg
      ? new VElement(tag, { svgNamespace: true, fixed: true })
      : new VElement(tag, { svgNamespace: false, fixed: true });
    el.ownerDocument = this;
    return el;
  }
  createTextNode(data) {
    const t = new VText(data == null ? '' : String(data));
    t.ownerDocument = this;
    return t;
  }
  createComment(data) {
    const c = new VComment(data == null ? '' : String(data));
    c.ownerDocument = this;
    return c;
  }
  createCDATASection(data) {
    const c = new VCDataSection(data == null ? '' : String(data));
    c.ownerDocument = this;
    return c;
  }
  createDocumentFragment() {
    const f = new VFragment();
    f.ownerDocument = this;
    return f;
  }
  /**
   * DOM Document.importNode(node, deep = false)：克隆外部节点（deep 默认 false），
   * 并把克隆本体与整棵子树 adopt 到本文档（ownerDocument = this）。原节点及其在
   * 原文档中的位置不变；事件监听按 cloneNode 语义不随克隆复制。非节点参数抛
   * TypeError；Document 节点按规范抛 NotSupportedError（宿主无 DOMException 时
   * 退化为同名 Error）。
   */
  importNode(node, deep = false) {
    if (!node || typeof node !== 'object' || typeof node.nodeType !== 'number'
      || typeof node.cloneNode !== 'function') {
      throw new TypeError("Failed to execute 'importNode' on 'Document': parameter 1 is not of type 'Node'.");
    }
    if (node.nodeType === 9) {
      const message = "Failed to execute 'importNode' on 'Document': The node provided is a document, which may not be imported.";
      const HostDOMException = typeof DOMException === 'function' ? DOMException : undefined;
      if (typeof HostDOMException === 'function') throw new HostDOMException(message, 'NotSupportedError');
      const err = new Error(message);
      err.name = 'NotSupportedError';
      throw err;
    }
    const clone = node.cloneNode(Boolean(deep));
    adoptInto(clone, this);
    if (clone._templateContent) clone._templateContent.ownerDocument = this;
    return clone;
  }
  createEvent(interfaceName) {
    // 宽松实现：Event/UIEvent/MouseEvent/KeyboardEvent 等一律返回 VEvent，
    // initEvent/initMouseEvent/initKeyboardEvent 补丁常用字段。
    const ev = new VEvent('event');
    ev.initEvent = (type, bubbles, cancelable) => {
      ev.type = String(type);
      ev.bubbles = Boolean(bubbles);
      ev.cancelable = Boolean(cancelable);
    };
    ev.initMouseEvent = (type, bubbles, cancelable, _view, _detail, sx, sy, cx, cy) => {
      ev.initEvent(type, bubbles, cancelable);
      if (typeof cx === 'number') ev.clientX = cx;
      if (typeof cy === 'number') ev.clientY = cy;
      if (typeof sx === 'number') ev.screenX = sx;
      if (typeof sy === 'number') ev.screenY = sy;
    };
    ev.initKeyboardEvent = (type, bubbles, cancelable, _view, key) => {
      ev.initEvent(type, bubbles, cancelable);
      if (key !== undefined) ev.key = String(key);
    };
    void interfaceName;
    return ev;
  }
  createRange() {
    const doc = this;
    return {
      startContainer: doc.body,
      startOffset: 0,
      endContainer: doc.body,
      endOffset: 0,
      collapsed: true,
      commonAncestorContainer: doc.body,
      setStart(node, offset) { this.startContainer = node; this.startOffset = offset; this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
      setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
      selectNode(node) { this.startContainer = node.parentNode || node; this.endContainer = node.parentNode || node; },
      selectNodeContents(node) { this.startContainer = node; this.endContainer = node; this.startOffset = 0; this.endOffset = node.childNodes.length; },
      collapse(toStart) { if (toStart) { this.endContainer = this.startContainer; this.endOffset = this.startOffset; } else { this.startContainer = this.endContainer; this.startOffset = this.endOffset; } this.collapsed = true; },
      cloneRange() { const r = doc.createRange(); Object.assign(r, this); return r; },
      toString() {
        const sc = this.startContainer;
        if (!sc) return '';
        if (sc.nodeType === 3) {
          const ec = this.endContainer;
          if (ec === sc) return (sc.data || '').slice(this.startOffset, this.endOffset);
          return (sc.data || '').slice(this.startOffset);
        }
        return sc.textContent || '';
      },
    };
  }
  /**
   * M233: inject the unified-core hit-test binding for elementFromPoint /
   * elementsFromPoint. Accepts a core handle `{ exports, memory, capabilities }`,
   * a provider function resolved lazily on every query (the web boot loads the
   * core after document creation), or null to clear. Without a core the
   * document hit queries fail closed (null / []).
   */
  setHitCoreProvider(provider) {
    this._disposeHitCoreAdapter();
    this._hitCoreProvider = typeof provider === 'function'
      || (provider !== null && typeof provider === 'object')
      ? provider
      : null;
    return this;
  }
  _disposeHitCoreAdapter() {
    const adapter = this._hitCoreAdapter;
    this._hitCoreAdapter = null;
    this._hitCoreAdapterSource = null;
    if (adapter && typeof adapter.dispose === 'function') {
      try { adapter.dispose(); } catch { /* best-effort release */ }
    }
  }
  _hitCoreAdapterFor() {
    const provider = this._hitCoreProvider;
    if (!provider) {
      if (this._hitCoreAdapter !== null || this._hitCoreAdapterSource !== null) this._disposeHitCoreAdapter();
      return null;
    }
    let source = provider;
    if (typeof provider === 'function') {
      try {
        source = provider();
      } catch {
        this._disposeHitCoreAdapter();
        return null;
      }
    }
    if (!source || typeof source !== 'object') {
      this._disposeHitCoreAdapter();
      return null;
    }
    if (source !== this._hitCoreAdapterSource) {
      this._disposeHitCoreAdapter();
      this._hitCoreAdapterSource = source;
      try {
        this._hitCoreAdapter = createHitCoreAdapter({ core: source });
      } catch {
        this._hitCoreAdapter = null;
      }
    }
    return this._hitCoreAdapter;
  }
  /**
   * M451: inject the unified-core selector-query binding for
   * querySelector/querySelectorAll/matches/closest. Accepts a core handle
   * `{ exports, memory }`, a raw wasm exports object, or a provider function
   * resolved lazily on every query (web boot loads the core after document
   * creation), or null to clear. Without the query exports the selector
   * entry points keep the JS matcher oracle (feature detect); a present but
   * mismatched kernel surface fails closed with QueryCoreAdapterError.
   * M529: a provider function that throws fails closed as well — the error
   * propagates instead of falling back to the JS matcher.
   */
  setQueryCoreProvider(provider) {
    this._disposeQueryCoreAdapter();
    this._queryCoreProvider = typeof provider === 'function'
      || (provider !== null && typeof provider === 'object')
      ? provider
      : null;
    return this;
  }
  /** M529: current selector-query core provider (function, binding object or null). */
  getQueryCoreProvider() {
    return this._queryCoreProvider;
  }
  _disposeQueryCoreAdapter() {
    const adapter = this._queryCoreAdapter;
    this._queryCoreAdapter = null;
    this._queryCoreAdapterSource = null;
    if (adapter && typeof adapter.dispose === 'function') {
      try { adapter.dispose(); } catch { /* best-effort release */ }
    }
  }
  _queryCoreAdapterFor() {
    const provider = this._queryCoreProvider;
    if (!provider) {
      if (this._queryCoreAdapter !== null || this._queryCoreAdapterSource !== null) {
        this._disposeQueryCoreAdapter();
      }
      return null;
    }
    let source = provider;
    if (typeof provider === 'function') {
      try {
        source = provider();
      } catch (err) {
        // M529: a throwing provider fails closed (error propagates) instead of
        // silently falling back to the JS matcher.
        this._disposeQueryCoreAdapter();
        throw err;
      }
    }
    if (!source || typeof source !== 'object') {
      this._disposeQueryCoreAdapter();
      return null;
    }
    if (source !== this._queryCoreAdapterSource) {
      this._disposeQueryCoreAdapter();
      this._queryCoreAdapterSource = source;
      try {
        this._queryCoreAdapter = createQueryCoreAdapter({ core: source });
      } catch (err) {
        // M529: a present-but-invalid query core surface fails closed on the
        // first query; dropping the cached source makes every later query
        // re-validate and throw instead of silently using the JS matcher.
        this._disposeQueryCoreAdapter();
        throw err;
      }
    }
    return this._queryCoreAdapter;
  }
  /**
   * M497: resolve the kernel selector parser for this document's core handle
   * (cached on the adapter instance, so one parser per core handle). Returns
   * null when no adapter is bound or the core lacks the selector-parse
   * surface; a present but invalid selector surface fails closed.
   */
  _querySelectorParserFor() {
    const adapter = this._queryCoreAdapterFor();
    if (!adapter || typeof adapter.selectorKernelParser !== 'function') return null;
    return adapter.selectorKernelParser();
  }
  _hitPoints(x, y) {
    const px = coerceDouble(x);
    const py = coerceDouble(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    let viewport = null;
    try { viewport = readViewportSize(this); } catch { viewport = null; }
    if (viewport && (px < 0 || py < 0 || px >= viewport.width || py >= viewport.height)) return null;
    let hitEl = null;
    try { hitEl = this.documentElement; } catch { hitEl = null; }
    if (!hitEl) {
      try { hitEl = this.body; } catch { hitEl = null; }
    }
    if (!hitEl) return null;
    const adapter = this._hitCoreAdapterFor();
    if (!adapter) return null;
    try {
      return adapter.collectHitElementsAtPoint({ doc: this, x: px, y: py });
    } catch {
      return null;
    }
  }
  /** CSSOM View：点处最上层元素；坐标为视口 CSS px，越界/非有限/无法转换返回 null。 */
  elementFromPoint(x, y) {
    const hits = this._hitPoints(x, y);
    return hits && hits.length ? hits[0] : null;
  }
  /** CSSOM View：点处元素列表（最上层在前）；越界/非有限/无法转换返回 []。 */
  elementsFromPoint(x, y) {
    const hits = this._hitPoints(x, y);
    return hits || [];
  }
  // ---- id 索引（Map<id, Set<node>>，保留重复 id 的全部节点）----
  _trackIdNode(id, node) {
    let set = this._idIndex.get(id);
    if (!set) { set = new Set(); this._idIndex.set(id, set); }
    set.add(node);
  }
  _untrackIdNode(id, node) {
    const set = this._idIndex.get(id);
    if (!set) return;
    set.delete(node);
    if (set.size === 0) this._idIndex.delete(id);
  }
  _registerSubtree(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      const id = node._attrs.get('id');
      if (id) this._trackIdNode(id, node);
      // `<template>` 内容惰性（M614）：内容元素不进文档 id 索引，直到经
      // content 视图挂出（appendChild 摘除时走正常登记路径）前不可被
      // getElementById 命中。template 元素自身的 id 仍登记。
      if (node._tagLower === 'template') return;
    }
    // 叶节点（文本/注释/空元素）无子树可走：appendChild/removeChild 每次都经
    // _notifyInsertedIntoTree/_notifyRemovedFromTree 打到这里，省掉空数组分配与迭代器。
    const kids = node.childNodes;
    if (!kids || !kids.length) return;
    for (let i = 0; i < kids.length; i++) this._registerSubtree(kids[i]);
  }
  _unregisterSubtree(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      const id = node._attrs.get('id');
      if (id) this._untrackIdNode(id, node);
      if (node._tagLower === 'template') return;
    }
    const kids = node.childNodes;
    if (!kids || !kids.length) return;
    for (let i = 0; i < kids.length; i++) this._unregisterSubtree(kids[i]);
  }
  _updateIdIndex(node, oldId, newId) {
    if (oldId && oldId !== newId) this._untrackIdNode(oldId, node);
    if (newId) {
      // 仅当节点已接入文档树时登记；未接入的节点等挂载时再登记。
      // template 内容惰性（M614）：内容元素即便 setAttribute('id') 也不登记，
      // 直到经 content 视图摘出挂入真实树（_registerSubtree 正常路径登记）。
      if (this.contains(node) && !this._inTemplateContent(node)) this._trackIdNode(newId, node);
    }
  }
  /** 节点是否位于某 `<template>` 内容子树内（经 content 视图的 parentNode 链判定）。 */
  _inTemplateContent(node) {
    let cur = node && node.parentNode;
    while (cur) {
      if (cur.nodeType === 11 && cur.parentNode && cur.parentNode._tagLower === 'template') return true;
      cur = cur.parentNode;
    }
    return false;
  }
  _rebuildIdIndex() {
    this._idIndex.clear();
    this._registerSubtree(this.documentElement);
  }
  getElementById(id) {
    const key = String(id == null ? '' : id);
    if (!key) return null;
    const set = this._idIndex.get(key);
    if (set && set.size) {
      let best = null;
      for (const n of [...set]) {
        if (n._attrs.get('id') !== key || !this.contains(n)) { set.delete(n); continue; }
        if (best === null || compareTreeOrder(n, best) < 0) best = n;
      }
      if (set.size === 0) this._idIndex.delete(key);
      if (best) return best;
    }
    // 兜底全树扫描（索引未覆盖的路径）：返回文档顺序第一个命中。
    for (const el of collectElements(this, true)) {
      if (el._attrs.get('id') === key) { this._trackIdNode(key, el); return el; }
    }
    return null;
  }
  // ---- 查询 ----
  querySelector(selector) { return queryOne(this.documentElement || this, selector, true); }
  querySelectorAll(selector) { return queryAll(this.documentElement || this, selector, true); }
  getElementsByTagName(tag) {
    const t = String(tag).toUpperCase();
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => t === '*' || tagUpperMatches(e, t))); // M63
  }
  getElementsByClassName(cls) {
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => classTokensMatch(e, cls))); // M82 round 3
  }
  getElementsByName(name) {
    const v = String(name);
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => { const at = e._attrs; if (at && typeof at.get === 'function') { const av = at.get('name'); return av !== undefined && av === v; } return e.getAttribute('name') === v; })); // M63
  }
  getElementsByTagNameNS(ns, localName) {
    const n = ns == null ? '' : String(ns);
    const ln = localName == null ? '' : String(localName);
    const wantLocal = ln === '*' ? '*' : ln.toLowerCase();
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => { // M63
      if (n !== '') { const elNs = typeof e._svgNamespace === 'boolean' ? (e._svgNamespace ? SVG_NS : 'http' + '://www.w3.org/1999/xhtml') : (e.namespaceURI ?? ''); if (elNs !== n) return false; }
      if (wantLocal === '*') return true;
      const canon = e._tagCanonical;
      if (typeof canon === 'string' && canon.indexOf(':') >= 0) return String(e.localName ?? e._tagLower ?? '').toLowerCase() === wantLocal;
      return (typeof e._tagLower === 'string' ? e._tagLower : String(e.localName ?? e._tagLower ?? '').toLowerCase()) === wantLocal;
    }));
  }
  // Document element collections (M649, static Arrays like all other vnode
  // lists; namedItem works via makeNodeList id/name matching):
  // forms/images/embeds/plugins/links/anchors/applets/scripts.
  _elementsByTagList(tag) {
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => e._tagLower === tag)); // M63
  }
  get forms() { return this._elementsByTagList('form'); }
  get images() { return this._elementsByTagList('img'); }
  get embeds() { return this._elementsByTagList('embed'); }
  get plugins() { return this._elementsByTagList('object'); }
  get links() {
    // M82 round 3: _attrs 直读（与 getElementsByName 同快路）；hasAttribute
    // own-shadow 经 query.mjs 的 prototype-identity 闸（hasAttrFastOk）拦截后
    // 回退公共方法口径（基线 hasAttribute 语义不变），假节点无 _attrs 时同回退（M63）。
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => {
      if (e._tagLower !== 'a' && e._tagLower !== 'area') return false;
      if (hasAttrFastOk(e)) {
        const key = typeof e._attrKey === 'function' ? e._attrKey('href') : 'href';
        return e._attrs.has(key);
      }
      return typeof e.hasAttribute === 'function' && e.hasAttribute('href');
    })); // M63+M82
  }
  get anchors() {
    return makeNodeList(collectMatchingElements(this.documentElement || this, true, (e) => {
      if (e._tagLower !== 'a') return false;
      if (hasAttrFastOk(e)) {
        const key = typeof e._attrKey === 'function' ? e._attrKey('name') : 'name';
        return e._attrs.has(key);
      }
      return typeof e.hasAttribute === 'function' && e.hasAttribute('name');
    })); // M63+M82
  }
  get applets() { return this._elementsByTagList('applet'); }
  get scripts() { return this._elementsByTagList('script'); }
  /** Shared form.elements walk (see nodes.mjs formElementsOf). */
  _formElements(formEl) { return formElementsOf(formEl); }
  // ---- 脏队列 ----
  /** 双签名：节点调用 `doc._enqueueDirty(node, mask)`；document 自身调用 `doc._enqueueDirty(mask)`。 */
  _enqueueDirty(nodeOrMask, mask) {
    if (mask === undefined && typeof nodeOrMask === 'number') {
      this._recordDirty(this, nodeOrMask);
      return;
    }
    this._recordDirty(nodeOrMask, mask);
  }
  _recordDirty(node, mask) {
    if (!node) return;
    // 逐帧热路径：DIRTY 常量入参已是合法非负整数，内联 mergeDirtyMask 的
    // 「裁剪到 DIRTY_MASK」语义；仅负数走原函数以保留 RangeError 契约。
    const raw = mask | 0;
    const m = raw < 0 ? mergeDirtyMask(0, raw) : raw & DIRTY_MASK;
    if (!m) return;
    const idx = this._dirtyIndex;
    const existing = idx.get(node);
    if (existing !== undefined) {
      idx.set(node, existing | m);
    } else {
      // 热路径只记 node→mask 数字与首次出现顺序，不构造 {node, mask} 记录对象；
      // 记录在 flushDirtyBatch 投递或外部读取 _dirtyRecords 时才延迟物化。
      idx.set(node, m);
      this._dirtyOrder.push(node);
    }
    if (this._dirtyRecordsView !== null) this._dirtyRecordsView = null;
    this._maybeScheduleDelivery();
  }
  markDirty(node, mask) { this._recordDirty(node, mask); }
  _clearDirty() {
    this._dirtyOrder.length = 0;
    this._dirtyIndex.clear();
    this._dirtyRecordsView = null;
  }
  /** 跨文档迁出子树时，清理旧文档脏队列里属于该子树的记录。 */
  _pruneDirtySubtree(node) {
    if (!node) return;
    let removed = false;
    const walk = (n) => {
      if (this._dirtyIndex.delete(n)) removed = true;
      const kids = n.childNodes;
      if (!kids || !kids.length) return;
      for (let i = 0; i < kids.length; i++) walk(kids[i]);
    };
    walk(node);
    if (removed) {
      const order = this._dirtyOrder;
      let w = 0;
      for (let i = 0; i < order.length; i++) {
        if (this._dirtyIndex.has(order[i])) order[w++] = order[i];
      }
      order.length = w;
      this._dirtyRecordsView = null;
    }
  }
  get dirtyPendingCount() { return this._dirtyOrder.length; }
  hasPendingDirty() { return this._dirtyOrder.length > 0; }
  /** 兼容视图 [{node, mask}]（首次出现顺序）：同一脏状态内延迟物化并复用。 */
  get _dirtyRecords() {
    let view = this._dirtyRecordsView;
    if (view === null) {
      const order = this._dirtyOrder;
      const idx = this._dirtyIndex;
      view = new Array(order.length);
      for (let i = 0; i < order.length; i++) view[i] = { node: order[i], mask: idx.get(order[i]) };
      this._dirtyRecordsView = view;
    }
    return view;
  }
  set _dirtyRecords(records) {
    this._dirtyOrder.length = 0;
    this._dirtyIndex.clear();
    this._dirtyRecordsView = null;
    if (!Array.isArray(records)) return;
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (!r || !r.node) continue;
      this._dirtyOrder.push(r.node);
      this._dirtyIndex.set(r.node, (r.mask | 0) & DIRTY_MASK);
    }
    this._dirtyRecordsView = records;
  }
  _resolveFrameScheduler() {
    // 每条脏记录都会经 _maybeScheduleDelivery 走到这里：不分配候选数组。
    for (let i = 0; i < 3; i++) {
      const c = i === 0 ? this._frameScheduler : (i === 1 ? this._platform : this.defaultView);
      if (!c) continue;
      if (typeof c === 'function') return c;
      if (typeof c === 'object') {
        if (typeof c.requestFrame === 'function') return (cb) => c.requestFrame(cb);
        if (typeof c.requestAnimationFrame === 'function') return (cb) => c.requestAnimationFrame(cb);
      }
    }
    return null;
  }
  _hasFrameScheduler() {
    for (let i = 0; i < 3; i++) {
      const c = i === 0 ? this._frameScheduler : (i === 1 ? this._platform : this.defaultView);
      if (!c) continue;
      if (typeof c === 'function') return true;
      if (typeof c === 'object' && (typeof c.requestFrame === 'function' || typeof c.requestAnimationFrame === 'function')) return true;
    }
    return false;
  }
  _maybeScheduleDelivery() {
    if (!this._dirtySubscribers.size || this._delivering || this._deliveryScheduled || this._inScheduleCall) return;
    if (!this._dirtyOrder.length) return;
    if (!this._hasFrameScheduler()) return;
    this._scheduleDelivery();
  }
  _scheduleDelivery() {
    if (this._deliveryScheduled || this._delivering || this._inScheduleCall) return;
    let requestFrame = this._resolveFrameScheduler();
    if (!requestFrame) return;
    let guard = 0;
    while (requestFrame) {
      this._deliveryScheduled = true;
      this._inScheduleCall = true;
      let ranSync = false;
      try {
        requestFrame(() => {
          this._deliveryScheduled = false;
          if (this._delivering) return;
          ranSync = true;
          try { this.deliverDirtyBatch(); } catch { /* 订阅者异常不打断宿主帧循环 */ }
        });
      } catch (err) {
        this._deliveryScheduled = false;
        this._inScheduleCall = false;
        throw err;
      }
      this._inScheduleCall = false;
      // 异步调度：等真实帧回调触发后再投递。
      if (!ranSync) break;
      // 同步调度：回调内新增的脏记录在本次调用内按下一帧再排一次（有界循环）。
      if (this._delivering) break;
      if (!(this._dirtyOrder.length && this._dirtySubscribers.size)) break;
      if (++guard >= 1000) break;
      requestFrame = this._resolveFrameScheduler();
      if (!requestFrame) break;
    }
  }
  /**
   * 取走合并后的脏批次；默认同时投递给 onDirtyBatch 订阅者（受重入守卫保护）。
   * 传 { notify: false } 只做同步拉取不触发订阅者。
   */
  flushDirtyBatch(options) {
    const notify = !options || options.notify !== false;
    if (this._delivering) return [];
    const order = this._dirtyOrder; // M63: manual copy loop (fresh records/order)
    const idx = this._dirtyIndex;
    const batch = new Array(order.length);
    for (let i = 0; i < order.length; i++) {
      const n = order[i];
      batch[i] = { node: n, mask: idx.get(n) };
    }
    order.length = 0;
    idx.clear();
    this._dirtyRecordsView = null;
    if (notify && batch.length && this._dirtySubscribers.size) {
      this._delivering = true;
      let firstError = null;
      try {
        for (const cb of [...this._dirtySubscribers]) {
          if (!this._dirtySubscribers.has(cb)) continue;
          try { cb(batch); } catch (err) { if (!firstError) firstError = err; }
        }
      } finally {
        this._delivering = false;
      }
      if (this._dirtyOrder.length && this._dirtySubscribers.size && !this._inScheduleCall) {
        try { this._scheduleDelivery(); } catch { /* 调度失败不阻塞本次投递结果 */ }
      }
      if (firstError) throw firstError;
    }
    return batch;
  }
  deliverDirtyBatch() { return this.flushDirtyBatch(); }
  notifyDirtySubscribers() { return this.flushDirtyBatch(); }
  onDirtyBatch(cb) {
    if (typeof cb !== 'function') throw new TypeError('onDirtyBatch requires a function');
    this._dirtySubscribers.add(cb);
    this._maybeScheduleDelivery();
    return () => { this._dirtySubscribers.delete(cb); };
  }
  setFrameScheduler(scheduler) {
    this._frameScheduler = scheduler || null;
    this._maybeScheduleDelivery();
  }
  setPlatform(platform) {
    this._platform = platform || null;
    this._maybeScheduleDelivery();
  }
  // ---- 文档可见性/全屏/焦点/字体/canvas 后端安全默认 ----
  get hidden() { return this._hidden === true; }
  set hidden(value) {
    this._hidden = Boolean(value);
    this._visibilityState = this._hidden ? 'hidden' : 'visible';
  }
  get visibilityState() { return this._visibilityState; }
  set visibilityState(value) {
    const state = String(value);
    this._visibilityState = state || 'visible';
    this._hidden = this._visibilityState === 'hidden';
  }
  hasFocus() { return this._hasFocus === true; }
  /** M732: focus() records the element whose focus pseudos must be restored when the document regains focus. */
  _noteFocusRequest(el) {
    this._focusPseudoTarget = el && el.nodeType === 1 ? el : null;
  }
  /**
   * M732: document focus transition (host window focus/blur or options.hasFocus).
   * Blink keeps activeElement when the document loses system focus, but
   * :focus/:focus-visible/:focus-within stop matching; on regain they are
   * re-applied to the current activeElement chain. Pseudos are written through
   * element._syncFocusPseudo (the same gated setPseudoState entry), so kernel
   * tree encode (node._pseudo) and the JS matcher stay in agreement.
   */
  _setFocused(flag) {
    const next = Boolean(flag);
    if (this._hasFocus === next) return this._hasFocus;
    this._hasFocus = next;
    const active = this.activeElement;
    const target = this._focusPseudoTarget;
    const clearChain = (el) => {
      if (!el || el.nodeType !== 1) return;
      if (typeof el._syncFocusPseudo === 'function') {
        el._syncFocusPseudo('focus', false);
        el._syncFocusPseudo('focus-visible', false);
      }
      let cur = el;
      let guard = 0;
      while (cur && cur.nodeType === 1 && guard < 100000) {
        if (typeof cur._syncFocusPseudo === 'function') cur._syncFocusPseudo('focus-within', false);
        cur = cur.parentNode;
        guard += 1;
      }
    };
    const applyChain = (el) => {
      if (!el || el.nodeType !== 1) return;
      if (typeof el._syncFocusPseudo === 'function') {
        el._syncFocusPseudo('focus', true);
        el._syncFocusPseudo('focus-visible', true);
      }
      let cur = el;
      let guard = 0;
      while (cur && cur.nodeType === 1 && guard < 100000) {
        if (typeof cur._syncFocusPseudo === 'function') cur._syncFocusPseudo('focus-within', true);
        cur = cur.parentNode;
        guard += 1;
      }
    };
    if (!next) {
      if (target && target !== active) clearChain(target);
      clearChain(active);
    } else {
      const restore = (target && target.nodeType === 1 && target === active)
        ? target
        : (active && active.nodeType === 1 && active !== this.body ? active : null);
      if (restore) applyChain(restore);
    }
    return this._hasFocus;
  }
  exitFullscreen() {
    this.fullscreenElement = null;
    return Promise.resolve();
  }
  requestFullscreen() { return Promise.resolve(); }
  /**
   * 注入 canvas 后端钩子（契约见 nodes.mjs installCanvasSurface 注释）。
   * backend 为 null/undefined/非对象时清空为 null；返回当前后端。
   */
  setCanvasBackend(backend) {
    this._canvasBackend = backend && (typeof backend === 'object' || typeof backend === 'function')
      ? backend : null;
    return this._canvasBackend;
  }
  /**
   * 注入图片解码钩子（契约见 nodes.mjs installImageSurface 注释）。loader 为
   * null/undefined 时清空：此后 img 保持未完成态。loader 也可以是函数本身
   * `(src, img) => ...`、带 `load` 方法的对象，或带 `decodeImage` 方法的对象
   * （平台 decodeImage 风格）。返回当前 loader。
   */
  setImageLoader(loader) {
    this._imageLoader = loader && (typeof loader === 'object' || typeof loader === 'function')
      ? loader : null;
    return this._imageLoader;
  }
  /** 已解码图片缓存只读视图（src -> 已解码结果）；assembly 可按 src 取图建 resourceMap。 */
  get imageCache() { return this._imageCache; }
  /**
   * 按 src 查已解码图片：解码结果不带 image 句柄时 image 为解码结果本身，归一化为
   * { image, width, height, src }；src 从未解码返回 null。结果对象同时是 img 的 `_decodedImage`。
   */
  getDecodedImage(src) {
    const key = src == null ? '' : String(src);
    if (!this._imageCache || !this._imageCache.has(key)) return null;
    return this._imageCache.get(key);
  }
  /** 按 img 节点查已解码图片：节点自身 `_decodedImage` 优先，其次按当前 src 查缓存。 */
  getDecodedImageFor(img) {
    if (!img || typeof img !== 'object') return null;
    if (img._decodedImage) return img._decodedImage;
    const src = img._attrs && typeof img._attrs.get === 'function' ? img._attrs.get('src') : undefined;
    return src !== undefined && src !== null ? this.getDecodedImage(String(src)) : null;
  }
  /** 缓存预解码图片（供宿主直接塞字节解码结果；同时标记该 src 之后 img 加载命中缓存）。 */
  setDecodedImage(src, decoded) {
    const key = src == null ? '' : String(src);
    if (!decoded || typeof decoded !== 'object' || !key) return null;
    const entry = normalizedDecodedEntry(key, decoded);
    if (!entry) return null;
    if (!this._imageCache) this._imageCache = new Map();
    this._imageCache.set(key, entry);
    return entry;
  }
  setEventListenerErrorHandler(fn) {
    this._eventErrorHandler = typeof fn === 'function' ? fn : null;
  }
  // ---- WAAPI 注册表（M901，见 waapi.mjs）：文档级动画列表 + 可注入时钟 ----
  _registerAnimation(anim) {
    if (!anim) return;
    if (!Array.isArray(this._animations)) this._animations = [];
    if (!this._animations.includes(anim)) this._animations.push(anim);
  }
  _unregisterAnimation(anim) {
    if (!Array.isArray(this._animations)) return;
    const i = this._animations.indexOf(anim);
    if (i >= 0) this._animations.splice(i, 1);
  }
  /** 全部存活动画（running/paused/finished-fill）；Document.getAnimations() 面。 */
  getAnimations() {
    const src = Array.isArray(this._animations) ? this._animations : []; // M63 single-pass
    const out = [];
    for (let i = 0; i < src.length; i++) { const a = src[i]; if (a && (a.playState === 'running' || a.playState === 'paused' || a.playState === 'finished')) out.push(a); }
    return out;
  }
  /** 注入 WAAPI 时钟（函数或 null）；未注入时 waapi 回退 Date.now。 */
  setAnimationClock(fn) {
    this._animationClock = typeof fn === 'function' ? fn : null;
    return this._animationClock;
  }
  _animationNow() {
    if (typeof this._animationClock === 'function') {
      const v = Number(this._animationClock());
      if (Number.isFinite(v)) return v;
    }
    return Date.now();
  }
  /** 显式推进 WAAPI 时钟后同步刷新全部运行中动画（测试与无定时器宿主用）。 */
  tickAnimations() {
    const list = Array.isArray(this._animations) ? [...this._animations] : [];
    for (const anim of list) {
      if (anim && anim.playState === 'running' && typeof anim._tick === 'function') anim._tick();
    }
    return this.getAnimations();
  }
  setPseudoState(nodeOrId, name, active) {
    const node = typeof nodeOrId === 'string' ? this.getElementById(nodeOrId) : nodeOrId;
    if (!node) return false;
    if (typeof node.setPseudoState === 'function') node.setPseudoState(name, active);
    else this._recordDirty(node, DIRTY.PSEUDO_CLASS);
    return true;
  }
  // ---- 文本聚合 ----
  get textContent() {
    const kids = this.childNodes;
    const n = kids.length;
    if (n === 1) {
      const only = kids[0];
      const ot = only.nodeType;
      if (ot === 3) return only._data ?? '';
      if (ot === 1 || ot === 11 || ot === 9) return only.textContent;
      return '';
    }
    let out = '';
    for (let i = 0; i < n; i++) {
      const c = kids[i];
      const t = c.nodeType;
      if (t === 3) out += c._data ?? '';
      else if (t === 1 || t === 11 || t === 9) out += c.textContent;
    }
    return out;
  }
  set textContent(v) {
    // 同值早退契约与 VNode.textContent 一致：单文本子节点同内容 / 空文档写空串
    // 都不重建子树、不产脏位。
    const s = v == null ? '' : String(v);
    const kids = this.childNodes;
    const n = kids.length;
    if (n === 1 && kids[0].nodeType === 3 && (kids[0]._data ?? '') === s) return;
    if (n === 0 && s === '') return;
    // 就地摘除全部子节点（省掉 [...childNodes] 拷贝与逐个 _detachChild 的
    // indexOf/splice/重复入队）；id 索引注销与脏位形状与旧 detach+append 路径
    // 逐位一致：TEXT|CHILD_LIST（有旧孩子时再并 REMOVE）。
    for (let i = n - 1; i >= 0; i--) {
      const c = kids[i];
      c.parentNode = null;
      this._unregisterSubtree(c);
    }
    if (n) kids.length = 0;
    if (s) {
      const t = new VText(s);
      t.ownerDocument = this;
      t.parentNode = this;
      kids.push(t);
    }
    this._recordDirty(this, DIRTY.TEXT | DIRTY.CHILD_LIST | (n ? DIRTY.REMOVE : 0));
  }
  toHTML() {
    return '<!DOCTYPE html>' + (this.documentElement ? serializeNode(this.documentElement) : '');
  }
  // ---- 序列化到字符串（body 视角的便捷别名）----
  serialize() { return this.toHTML(); }
}

installEventHandlerProperties(VirtualDocument.prototype);

export function createVirtualDocument(defaultView = null, options = null) {
  return new VirtualDocument(defaultView, options);
}
/** 工厂别名：与任务书中的 VirtualDocument 命名并存，两者等价。 */
export function createDocument(defaultView = null, options = null) {
  return new VirtualDocument(defaultView, options);
}
export { VEvent, EVENT_PHASE, adoptInto };
