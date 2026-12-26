/**
 * 纯 JS 事件系统：VEvent + 监听器表 + 完整捕获/目标/冒泡分发。
 * 浏览器原生能力全部由注入方提供，本文件不访问任何宿主全局标识符。
 *
 * 语义要点：
 * - passive 监听器内 preventDefault() 不生效（defaultPrevented 不变）；
 * - 支持 options.signal（AbortSignal 兼容对象）：abort 后自动解绑且不再触发；
 * - once 监听器在回调执行前即标记移除，回调内同步重发同类型事件不会重入；
 * - defaultView 作为传播路径末端参与 capture/bubble（VNode 形态）或以保持 target
 *   不变的包装事件投递给宿主视图（仅冒泡阶段、且未被 stopPropagation 阻断）；
 * - 监听器异常路由到 doc._eventErrorHandler 或模块级 setEventListenerErrorHandler，
 *   默认静默，不中断同一事件其余监听器。
 */
export const EVENT_PHASE_NONE = 0;
export const EVENT_PHASE_CAPTURING = 1;
export const EVENT_PHASE_AT_TARGET = 2;
export const EVENT_PHASE_BUBBLING = 3;

let defaultListenerErrorHandler = null;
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
    this.type = String(type);
    this.bubbles = Boolean(options.bubbles);
    this.cancelable = Boolean(options.cancelable);
    this.composed = Boolean(options.composed);
    this.target = null;
    this.currentTarget = null;
    this.eventPhase = EVENT_PHASE_NONE;
    this.defaultPrevented = false;
    this.timeStamp = typeof options.timeStamp === 'number' ? options.timeStamp : 0;
    this.isTrusted = Boolean(options.isTrusted);
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.clientX !== undefined) this.clientX = options.clientX;
    if (options.clientY !== undefined) this.clientY = options.clientY;
    if (typeof options.clientX === 'number' && this.x === undefined) this.x = options.clientX;
    if (typeof options.clientY === 'number' && this.y === undefined) this.y = options.clientY;
    // 宿主注入的坐标字段（HostInputEvent 风格）直接透传。
    for (const k of ['x', 'y', 'button', 'buttons', 'key', 'code', 'deltaY', 'ctrlKey', 'shiftKey', 'altKey', 'pointerId']) {
      if (options[k] !== undefined) this[k] = options[k];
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
}
export const Event = VEvent;
export const EVENT_PHASE = Object.freeze({ NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 });

export function parseListenerOptions(options) {
  if (typeof options === 'boolean') return { capture: options, once: false, passive: false, signal: null };
  if (!options || typeof options !== 'object') return { capture: false, once: false, passive: false, signal: null };
  return {
    capture: Boolean(options.capture),
    once: Boolean(options.once),
    passive: Boolean(options.passive),
    signal: options.signal && typeof options.signal === 'object' ? options.signal : null,
  };
}
export function makeListenerRecord(listener, options) {
  const o = parseListenerOptions(options);
  const isObj = listener !== null && typeof listener === 'object';
  const fn = isObj ? (listener.handleEvent != null ? listener : null) : listener;
  return {
    listener, fn, capture: o.capture, once: o.once, passive: o.passive, removed: false,
    signal: o.signal, abortHandler: null,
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
function detachAbortSignal(rec) {
  if (rec.signal && rec.abortHandler && typeof rec.signal.removeEventListener === 'function') {
    try { rec.signal.removeEventListener('abort', rec.abortHandler); } catch { /* 宿主 signal 异常忽略 */ }
  }
  rec.signal = null;
  rec.abortHandler = null;
}
function markRemovedInMap(target, key, rec) {
  const list = getListenerMap(target, false)?.get(key);
  if (!list) return;
  list.forEach((r) => { if (r === rec) r.removed = true; });
  if (rec.removed) {
    const m = getListenerMap(target, false);
    if (m) m.set(key, list.filter((r) => !r.removed));
  }
}
export function addListener(target, type, listener, options) {
  if (listener == null) return;
  const rec = makeListenerRecord(listener, options);
  const validFn = typeof rec.fn === 'function';
  const validObj = rec.listener !== null && typeof rec.listener === 'object'
    && typeof rec.listener.handleEvent === 'function';
  if (!validFn && !validObj) {
    throw new TypeError('listener must be a function or an object with handleEvent');
  }
  if (rec.signal && rec.signal.aborted === true) return;
  const key = String(type);
  const map = getListenerMap(target, true);
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  const dup = list.some((r) => !r.removed && r.capture === rec.capture && r.listener === rec.listener);
  if (dup) return;
  list.push(rec);
  if (rec.signal && typeof rec.signal.addEventListener === 'function') {
    const signal = rec.signal;
    const onAbort = () => {
      rec.removed = true;
      detachAbortSignal(rec);
      markRemovedInMap(target, key, rec);
    };
    rec.abortHandler = onAbort;
    try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
  }
}
export function removeListener(target, type, listener, options) {
  const map = getListenerMap(target, false);
  if (!map) return;
  const key = String(type);
  const list = map.get(key);
  if (!list) return;
  const { capture } = parseListenerOptions(options);
  for (const r of list) {
    if (!r.removed && r.capture === capture && r.listener === listener) {
      r.removed = true;
      detachAbortSignal(r);
    }
  }
  map.set(key, list.filter((r) => !r.removed));
}
function runListeners(target, event, phase, onError) {
  const map = getListenerMap(target, false);
  const list = map ? map.get(event.type) : null;
  if (!list || list.length === 0) return;
  const snapshot = list.filter((r) => !r.removed);
  if (snapshot.length === 0) return;
  event.currentTarget = target;
  event.eventPhase = phase;
  for (const rec of snapshot) {
    if (rec.removed) continue;
    if (phase === EVENT_PHASE_CAPTURING && !rec.capture) continue;
    if (phase === EVENT_PHASE_BUBBLING && rec.capture) continue;
    // AT_TARGET 阶段两个通道都跑（与浏览器一致）。
    if (rec.once) {
      // 先移除再回调：回调内同步重发同类型事件不会再次命中原监听器。
      rec.removed = true;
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
  // 清理 once / 已移除
  map.set(event.type, list.filter((r) => !r.removed));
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
  }
  return !event.defaultPrevented;
}
