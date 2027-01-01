/**
 * 纯 JS 事件系统：VEvent + 监听器表 + 完整捕获/目标/冒泡分发。
 * 浏览器原生能力全部由注入方提供，本文件不访问任何宿主全局标识符。
 *
 * 语义要点：
 * - passive 监听器内 preventDefault() 不生效（defaultPrevented 不变）；
 * - 支持 options.signal（AbortSignal 兼容对象）：abort 后自动解绑且不再触发；
 * - once 监听器在回调执行前即标记移除，回调内同步重发同类型事件不会重入；
 * - `composedPath()` 在派发期间返回传播路径（target 起、无 window 段），派发后返回空数组；
 * - defaultView 作为传播路径末端参与 capture/bubble（VNode 形态）或以保持 target
 *   不变的包装事件投递给宿主视图（仅冒泡阶段、且未被 stopPropagation 阻断）；
 * - 每次派发入口清除上一次遗留的 stop propagation / stop immediate propagation 标志
 *   （等价于 DOM 派发结束时的清理），同一事件对象可再次派发（defaultPrevented 保留）；
 *   派发期间设置的 stop 标志在 dispatchTo 返回后保留，供外层组合派发
 *   （window 捕获 -> 目标 -> window 冒泡）读取 stopPropagation 结果；
 * - 监听器异常路由到 doc._eventErrorHandler 或模块级 setEventListenerErrorHandler，
 *   默认静默，不中断同一事件其余监听器。
 */
export const EVENT_PHASE_NONE = 0;
export const EVENT_PHASE_CAPTURING = 1;
export const EVENT_PHASE_AT_TARGET = 2;
export const EVENT_PHASE_BUBBLING = 3;

let defaultListenerErrorHandler = null;

/** 宿主注入输入字段静态表：VEvent 构造逐项透传，避免每次构造新建数组字面量。 */
const HOST_INPUT_FIELDS = Object.freeze(['x', 'y', 'button', 'buttons', 'key', 'code', 'deltaY', 'ctrlKey', 'shiftKey', 'altKey', 'pointerId']);
export function setEventListenerErrorHandler(fn) {
  defaultListenerErrorHandler = typeof fn === 'function' ? fn : null;
}
export function getEventListenerErrorHandler() {
  return defaultListenerErrorHandler;
}

export class VEvent {
  constructor(type, options = {}) {
    if (type === undefined || type === null || String(type) === '') {
      throw new TypeError('VEvent requires a non-empty type');
    }
    // options may be null/undefined/non-object (e.g. `new Event('x', null)`);
    // WebIDL treats a null dictionary as an empty dictionary.
    const init = options && typeof options === 'object' ? options : {};
    this.type = String(type);
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.composed = Boolean(init.composed);
    this.target = null;
    this.currentTarget = null;
    this.eventPhase = EVENT_PHASE_NONE;
    this.defaultPrevented = false;
    this.timeStamp = typeof init.timeStamp === 'number' ? init.timeStamp : 0;
    this.isTrusted = Boolean(init.isTrusted);
    if (init.detail !== undefined) this.detail = init.detail;
    if (init.clientX !== undefined) this.clientX = init.clientX;
    if (init.clientY !== undefined) this.clientY = init.clientY;
    if (typeof init.clientX === 'number' && this.x === undefined) this.x = init.clientX;
    if (typeof init.clientY === 'number' && this.y === undefined) this.y = init.clientY;
    // 宿主注入的坐标字段（HostInputEvent 风格）直接透传。
    for (let i = 0; i < HOST_INPUT_FIELDS.length; i++) {
      const k = HOST_INPUT_FIELDS[i];
      if (init[k] !== undefined) this[k] = init[k];
    }
    this._stop = false;
    this._stopImmediate = false;
    this._inDispatch = false;
    this._inPassive = false;
  }
  preventDefault() {
    if (this.cancelable && !this._inPassive) this.defaultPrevented = true;
  }
  stopPropagation() { this._stop = true; }
  stopImmediatePropagation() { this._stop = true; this._stopImmediate = true; }
  /** 派发期间的传播路径（target 起）；非派发期返回空数组（与浏览器派发后清空一致）。 */
  composedPath() {
    return this._dispatchPath ? [...this._dispatchPath] : [];
  }
}
export const Event = VEvent;
export class CustomEvent extends VEvent {
  constructor(type, init) {
    const options = init && typeof init === 'object' ? init : {};
    super(type, options);
    this.detail = options.detail === undefined ? null : options.detail;
  }
}
export const VCustomEvent = CustomEvent;
export const EVENT_PHASE = Object.freeze({ NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 });

/**
 * 读取监听器选项中的单个字段；宿主对象不可读（throwing getter、
 * revoked proxy）时回退 undefined 而不外抛。add/removeEventListener
 * 的 never-throw 契约（M1008）覆盖桥接与游戏代码对 options 的任意用法，
 * 缺失/不可读字段一律按默认值处理。
 */
function safeOptionField(options, key) {
  try {
    return options[key];
  } catch {
    return undefined;
  }
}

export function parseListenerOptions(options) {
  if (typeof options === 'boolean') return { capture: options, once: false, passive: false, signal: null };
  if (!options || typeof options !== 'object') return { capture: false, once: false, passive: false, signal: null };
  const signal = safeOptionField(options, 'signal');
  return {
    capture: Boolean(safeOptionField(options, 'capture')),
    once: Boolean(safeOptionField(options, 'once')),
    passive: Boolean(safeOptionField(options, 'passive')),
    signal: signal && typeof signal === 'object' ? signal : null,
  };
}
export function makeListenerRecord(listener, options) {
  let capture = false;
  let once = false;
  let passive = false;
  let signal = null;
  if (typeof options === 'boolean') {
    capture = options;
  } else if (options && typeof options === 'object') {
    const rawSignal = safeOptionField(options, 'signal');
    capture = Boolean(safeOptionField(options, 'capture'));
    once = Boolean(safeOptionField(options, 'once'));
    passive = Boolean(safeOptionField(options, 'passive'));
    signal = rawSignal && typeof rawSignal === 'object' ? rawSignal : null;
  }
  const isObj = listener !== null && typeof listener === 'object';
  let handleEvent = null;
  if (isObj) {
    try { handleEvent = listener.handleEvent; } catch { handleEvent = null; }
  }
  const fn = isObj ? (handleEvent != null ? listener : null) : listener;
  return {
    listener, fn, capture, once, passive, removed: false,
    signal, abortHandler: null,
  };
}
export function listenerKey(rec) {
  return rec.capture ? 'capture' : 'bubble';
}
export function callListener(rec, event, currentTarget) {
  const recv = rec.fn ?? rec.listener;
  if (typeof recv === 'function') {
    recv.call(currentTarget, event);
  } else if (recv && typeof recv.handleEvent === 'function') {
    recv.handleEvent(event);
  }
}
export function getListenerMap(target, create) {
  if (!target._listeners) {
    if (!create) return null;
    Object.defineProperty(target, '_listeners', { value: new Map(), enumerable: false, configurable: true, writable: true });
  }
  return target._listeners;
}
/** 安全读取 signal.aborted；宿主 signal 不可读时回退 false。 */
function safeSignalAborted(signal) {
  try {
    return signal.aborted === true;
  } catch {
    return false;
  }
}
function detachAbortSignal(rec) {
  if (rec.signal && rec.abortHandler) {
    try {
      const remove = rec.signal.removeEventListener;
      if (typeof remove === 'function') remove.call(rec.signal, 'abort', rec.abortHandler);
    } catch { /* 宿主 signal 异常忽略 */ }
  }
  rec.signal = null;
  rec.abortHandler = null;
}
function compactListenerList(list) {
  if (list._dispatchDepth > 0) {
    // 派发进行中不能就地压缩（会移动下标）；标记脏位，由派发收尾统一压缩。
    list._dispatchDirty = true;
    return list;
  }
  let write = 0;
  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    if (!rec.removed) {
      if (write !== i) list[write] = rec;
      write++;
    }
  }
  if (write !== list.length) list.length = write;
  return list;
}
function markRemovedInMap(target, key, rec) {
  const list = getListenerMap(target, false)?.get(key);
  if (!list) return;
  // rec is already flagged removed before this call; the list is the one it was
  // pushed into unless it was re-added elsewhere, so skip the redundant scan.
  rec.removed = true;
  compactListenerList(list);
}
export function addListener(target, type, listener, options) {
  if (listener == null) return;
  const rec = makeListenerRecord(listener, options);
  const validFn = typeof rec.fn === 'function';
  let validObj = false;
  if (rec.listener !== null && typeof rec.listener === 'object') {
    try { validObj = typeof rec.listener.handleEvent === 'function'; } catch { validObj = false; }
  }
  if (!validFn && !validObj) {
    throw new TypeError('listener must be a function or an object with handleEvent');
  }
  if (rec.signal && safeSignalAborted(rec.signal)) return;
  const key = String(type);
  const map = getListenerMap(target, true);
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  let dup = false;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r.removed && r.capture === rec.capture && r.listener === rec.listener) { dup = true; break; }
  }
  if (dup) return;
  list.push(rec);
  if (rec.signal && !safeSignalAborted(rec.signal)) {
    const signal = rec.signal;
    let addFn = null;
    try { addFn = signal.addEventListener; } catch { addFn = null; }
    if (typeof addFn === 'function') {
      const onAbort = () => {
        rec.removed = true;
        detachAbortSignal(rec);
        markRemovedInMap(target, key, rec);
      };
      rec.abortHandler = onAbort;
      try { addFn.call(signal, 'abort', onAbort, { once: true }); } catch { /* ignore */ }
      // A signal that aborted between the pre-check and addEventListener
      // subscription (or one whose addEventListener never fires) must not
      // keep the listener alive.
      if (safeSignalAborted(signal)) {
        rec.removed = true;
        detachAbortSignal(rec);
        markRemovedInMap(target, key, rec);
      }
    }
  }
}
export function removeListener(target, type, listener, options) {
  // removeEventListener never throws on hostile type/listener/options:
  // an unusable target or unparsable capture flag simply matches nothing
  // (in practice defaults to the bubble channel via parseListenerOptions).
  if (!target || (typeof target !== 'object' && typeof target !== 'function')) return;
  if (listener == null) return;
  let map = null;
  try { map = getListenerMap(target, false); } catch { return; }
  if (!map) return;
  let key;
  try { key = String(type); } catch { return; }
  const list = map.get(key);
  if (!list) return;
  const { capture } = parseListenerOptions(options);
  for (const r of list) {
    if (!r.removed && r.capture === capture && r.listener === listener) {
      r.removed = true;
      detachAbortSignal(r);
    }
  }
  compactListenerList(list);
}
/**
 * 元素/文档事件处理器 IDL 属性（onclick/onload/onerror/oninput/...）的类型表。
 * 属性值存入目标节点的监听器表（与 addEventListener 同表按注册顺序交错），
 * 不走 HTML 属性反射；inline `onclick="..."` 属性字符串不在此编译（无动态代码生成）。
 */
export const EVENT_HANDLER_TYPES = Object.freeze([
  'abort', 'animationcancel', 'animationend', 'animationiteration', 'animationstart',
  'auxclick', 'beforeinput', 'beforematch', 'beforetoggle', 'beforeunload',
  'blur', 'cancel', 'canplay', 'canplaythrough', 'change', 'click', 'close',
  'compositionend', 'compositionstart', 'compositionupdate', 'contentvisibilityautostatechange',
  'contextmenu', 'copy', 'cuechange', 'cut', 'dblclick', 'drag', 'dragend',
  'dragenter', 'dragleave', 'dragover', 'dragstart', 'drop', 'durationchange',
  'emptied', 'encrypted', 'ended', 'error', 'focus', 'focusin', 'focusout',
  'formdata', 'fullscreenchange', 'fullscreenerror', 'gotpointercapture',
  'hashchange', 'input', 'invalid', 'keydown', 'keypress', 'keyup', 'languagechange',
  'load', 'loadeddata', 'loadedmetadata', 'loadstart', 'lostpointercapture',
  'message', 'messageerror', 'mousedown', 'mouseenter', 'mouseleave', 'mousemove',
  'mouseout', 'mouseover', 'mouseup', 'mousewheel', 'offline', 'online',
  'pagehide', 'pageshow', 'paste', 'pause', 'play', 'playing', 'pointercancel',
  'pointerdown', 'pointerenter', 'pointerleave', 'pointerlockchange', 'pointerlockerror',
  'pointermove', 'pointerout', 'pointerover', 'pointerup', 'popstate', 'progress',
  'ratechange', 'readystatechange', 'rejectionhandled', 'reset', 'resize', 'scroll',
  'scrollend', 'scrollsnapchange', 'scrollsnapchanging', 'search',
  'securitypolicyviolation', 'seeked', 'seeking', 'select', 'selectionchange',
  'selectstart', 'slotchange', 'stalled', 'storage', 'submit', 'suspend',
  'timeupdate', 'toggle', 'touchcancel', 'touchend', 'touchmove', 'touchstart',
  'transitioncancel', 'transitionend', 'transitionrun', 'transitionstart',
  'unhandledrejection', 'unload', 'visibilitychange', 'volumechange', 'waiting', 'waitingforkey', 'wheel',
]);

function isEventHandlerValue(value) {
  if (typeof value === 'function') return true;
  return value !== null && typeof value === 'object' && typeof value.handleEvent === 'function';
}

/** 读取目标上指定类型的属性事件处理器（未设置为 null）。 */
export function getEventHandler(target, type) {
  const map = getListenerMap(target, false);
  if (!map) return null;
  const list = map.get(String(type));
  if (!list) return null;
  for (const rec of list) {
    if (!rec.removed && rec.eventHandler === true) return rec.handlerValue ?? null;
  }
  return null;
}

/**
 * 设置/替换/清除属性事件处理器。首次设置非空值时在监听器表末尾追加一条
 * 非捕获槽位；替换只改 handlerValue 不改注册位置；置 null/非可调用值移除槽位。
 * 触发时 this=注册元素、event 与 dispatchEvent 同对象；处理器返回 false 且事件
 * cancelable 时调用 preventDefault()（与 HTML 事件处理器语义一致）。
 */
export function setEventHandler(target, type, value) {
  const key = String(type);
  const handler = isEventHandlerValue(value) ? value : null;
  const existingMap = getListenerMap(target, false);
  const existingList = existingMap ? existingMap.get(key) : null;
  let rec = null;
  if (existingList) {
    for (const r of existingList) {
      if (!r.removed && r.eventHandler === true) { rec = r; break; }
    }
  }
  if (!handler) {
    if (rec) {
      rec.removed = true;
      rec.handlerValue = null;
      compactListenerList(existingList);
    }
    return;
  }
  if (rec) {
    rec.handlerValue = handler;
    return;
  }
  let record = null;
  const wrapper = function invokeEventHandler(event) {
    const h = record ? record.handlerValue : null;
    if (h == null) return;
    let result;
    if (typeof h === 'function') result = h.call(this, event);
    else if (typeof h.handleEvent === 'function') result = h.handleEvent(event);
    if (result === false && event && event.cancelable === true && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
  };
  record = makeListenerRecord(wrapper, null);
  record.eventHandler = true;
  record.handlerType = key;
  record.handlerValue = handler;
  const map = getListenerMap(target, true);
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  list.push(record);
}

/** 给原型安装 EVENT_HANDLER_TYPES 对应的 on* 访问器（enumerable=false，可配置）。 */
export function installEventHandlerProperties(proto) {
  if (!proto || (typeof proto !== 'object' && typeof proto !== 'function')) return;
  for (const type of EVENT_HANDLER_TYPES) {
    const prop = 'on' + type;
    if (Object.prototype.hasOwnProperty.call(proto, prop)) continue;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: false,
      get() { return getEventHandler(this, type); },
      set(value) { setEventHandler(this, type, value); },
    });
  }
}

function runListeners(target, event, phase, onError) {
  const map = getListenerMap(target, false);
  const list = map ? map.get(event.type) : null;
  if (!list || list.length === 0) return;
  // 索引遍历活跃列表替代每次 filter 快照：_dispatchDepth 阻止派发期间
  // removeListener 就地压缩造成的下标位移，新记录追加在 count 之后，
  // 语义与快照一致且零分配。
  const count = list.length;
  const capturing = phase === EVENT_PHASE_CAPTURING;
  const bubbling = phase === EVENT_PHASE_BUBBLING;
  const prevDepth = list._dispatchDepth || 0;
  list._dispatchDepth = prevDepth + 1;
  if (prevDepth === 0) list._dispatchDirty = false;
  let entered = false;
  let removedAny = false;
  try {
    for (let i = 0; i < count; i++) {
      const rec = list[i];
      if (rec.removed) continue;
      if (capturing && !rec.capture) continue;
      if (bubbling && rec.capture) continue;
      // AT_TARGET 阶段两个通道都跑（与浏览器一致）。
      if (!entered) {
        entered = true;
        event.currentTarget = target;
        event.eventPhase = phase;
      }
      if (rec.once) {
        // 先移除再回调：回调内同步重发同类型事件不会再次命中原监听器。
        rec.removed = true;
        removedAny = true;
        detachAbortSignal(rec);
      }
      event._inPassive = rec.passive;
      try {
        callListener(rec, event, target);
      } catch (err) {
        if (typeof onError === 'function') {
          try { onError(err, event, target); } catch { /* 错误钩子自身异常忽略 */ }
        }
      } finally {
        event._inPassive = false;
      }
      if (event._stopImmediate) break;
    }
  } finally {
    list._dispatchDepth = prevDepth;
  }
  // 清理 once / 已移除：只有本阶段真的移除了记录（once 或派发期间
  // removeListener/abort 标记了 _dispatchDirty）才原地压缩当前 map 列表；
  // 纯派发热路径（无 once / 无移除）零扫描、零 map 重查。
  if (removedAny || list._dispatchDirty) {
    const currentMap = getListenerMap(target, false);
    const currentList = currentMap ? currentMap.get(event.type) : null;
    if (currentList) compactListenerList(currentList);
  }
  if (prevDepth === 0) list._dispatchDirty = false;
}
/** 以包装事件投递给宿主 defaultView：保持原事件 target 不被改写。 */
function makeViewEvent(event, view) {
  return new Proxy(event, {
    get(t, prop) {
      if (prop === 'target') return t.target;
      if (prop === 'currentTarget') return view;
      if (prop === 'eventPhase') return EVENT_PHASE_BUBBLING;
      return Reflect.get(t, prop, t);
    },
    set(t, prop, value) { return Reflect.set(t, prop, value, t); },
    has(t, prop) { return prop in t; },
    ownKeys(t) { return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, prop) { return Reflect.getOwnPropertyDescriptor(t, prop); },
  });
}
export function dispatchTo(target, event) {
  if (!event || typeof event.type !== 'string') throw new TypeError('dispatchEvent requires an event with a type');
  if (event._inDispatch) throw new TypeError('event is already being dispatched');
  // 在入口清除遗留的 stop 标志（等价于 DOM 派发结束时的清理），而不在 finally
  // 清除：组合派发（外层先跑宿主 window 捕获，再把目标阶段交给 dispatchTo，
  // 返回后读取 _stop 决定是否跑 window 冒泡）依赖内层返回后 stop 信号仍然可见。
  event._stop = false;
  event._stopImmediate = false;
  event._inDispatch = true;
  event.target = target;
  const doc = target.ownerDocument || null;
  const dv = doc ? doc.defaultView : null;
  const dvIsNode = !!(dv && dv !== target && typeof dv.nodeType === 'number' && typeof dv.addEventListener === 'function');
  const dvHost = (!dvIsNode && dv && dv !== target && typeof dv.dispatchEvent === 'function') ? dv : null;
  const onError = (doc && typeof doc._eventErrorHandler === 'function')
    ? doc._eventErrorHandler
    : defaultListenerErrorHandler;
  const path = [];
  let cur = target;
  while (cur) { path.push(cur); cur = cur.parentNode || null; }
  // path[0]=target, path[last]=root
  event._dispatchPath = path;
  try {
    // 捕获：宿主视图(VNode 形态) -> root -> target 的父
    if (dvIsNode && !event._stop) runListeners(dv, event, EVENT_PHASE_CAPTURING, onError);
    for (let i = path.length - 1; i >= 1; i--) {
      if (event._stop) break;
      runListeners(path[i], event, EVENT_PHASE_CAPTURING, onError);
    }
    // 目标
    if (!event._stop) runListeners(target, event, EVENT_PHASE_AT_TARGET, onError);
    // 冒泡：target 的父 -> root -> 宿主视图
    if (event.bubbles && !event._stop) {
      for (let i = 1; i < path.length; i++) {
        if (event._stop) break;
        runListeners(path[i], event, EVENT_PHASE_BUBBLING, onError);
      }
      if (dvIsNode && !event._stop) runListeners(dv, event, EVENT_PHASE_BUBBLING, onError);
      if (dvHost && !event._stop) {
        try { dvHost.dispatchEvent(makeViewEvent(event, dvHost)); } catch { /* 宿主视图异常忽略 */ }
      }
    }
  } finally {
    event.currentTarget = null;
    event.eventPhase = EVENT_PHASE_NONE;
    event._inDispatch = false;
    event._dispatchPath = null;
  }
  return !event.defaultPrevented;
}
