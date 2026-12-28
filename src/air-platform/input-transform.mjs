/**
 * 原生事件（Pointer / Mouse / Touch / Wheel / Keyboard）→ HostInputEvent 的纯函数归一化。
 *
 * 约束：
 * - 纯函数、零依赖、浏览器 / Node 均可运行；不访问任何全局 DOM 能力。
 * - 坐标一律换算为逻辑 CSS 像素：`clientX - canvasRect.left`、`clientY - canvasRect.top`，
 *   **绝不乘 DPR**（DPR 只影响后台绘制分辨率，不影响输入逻辑坐标）。
 * - 未知事件类型返回 null，由调用方决定忽略。
 * - 字段形状遵循 air-contracts/vnode-contract.mjs 的 HostInputEvent typedef，
 *   并附加下游输入桥需要的转发字段：pointerType、metaKey、deltaX/deltaMode、
 *   touches/changedTouches（已换算为逻辑坐标的纯对象数组）。必填字段为
 *   type/x/y/button/buttons/timeStamp；pointerType 在指针/鼠标/触摸事件上恒定存在，
 *   避免下游把缺失类型默认成 mouse（触摸 tap 会误发兼容鼠标事件并残留 hover）。
 * - BrowserHost 只把 pointer*（含 pointerType='touch' 的触摸指针）与 wheel/键盘
 *   转发给 onInput 消费者，不转发原始 touch*（浏览器的规范触摸流是 pointer*）；
 *   touch* 归一化仍保留给直接调用方，多指 changedTouches 可用
 *   expandTouchChangedTouches 逐指展开，pointerId 经 TOUCH_POINTER_ID_OFFSET 偏移。
 * - 公开面不变量（加固，valid-input 行为不变）：本模块永不抛错——任何
 *   字段读取都 fail-closed 为缺失值（扔出异常的 getter、抛错的 Proxy
 *   trap、`now()` 抛错/返回不可用值均按未提供处理），非法/未知输入
 *   统一映射为 null（normalizePointerLike）/ []（expandTouchChangedTouches）；
 *   touch 列表 length 必须是安全整数（负数、小数、NaN/Infinity、BigInt
 *   或超大值均按缺失处理），迭代上限钳制，列表元素逐项快照后构造全新
 *   纯对象（从不回写/复用输入对象）。有限数值中的 -0 一律规范为 +0
 *   （坐标/时间戳/按键/pointerId/identifier/wheel 增量），下游按
 *   Object.is 或 Map key 比对时不被 -0 击穿。touch identifier 必须是
 *   安全整数，派生 pointerId 仍落在 OFFSET 独立区间且不与合法
 *   pointerId 映射冲突；负 identifier 不产生负数 pointerId。
 */

export const SUPPORTED_INPUT_TYPES = Object.freeze([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'mousedown',
  'mousemove',
  'mouseup',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'wheel',
  'keydown',
  'keyup',
]);

export const POINTER_INPUT_TYPES = Object.freeze([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
]);

export const MOUSE_INPUT_TYPES = Object.freeze([
  'mousedown',
  'mousemove',
  'mouseup',
]);

export const TOUCH_INPUT_TYPES = Object.freeze([
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
]);

export const KEYBOARD_INPUT_TYPES = Object.freeze(['keydown', 'keyup']);

/**
 * 直接调用 normalizePointerLike 归一化 touch* 时 pointerId 使用的偏移。
 * W3C Touch Events 的 identifier 是小整数且会复用（0、1、2…），与 Pointer Events 的
 * pointerId（鼠标通常为 1）在同一 `p:${pointerId}` 命名空间会冲突并覆盖彼此的按压
 * 记录；touch 派生 pointerId 统一放到 TOUCH_POINTER_ID_OFFSET + identifier 的独立区间，
 * touches/changedTouches 聚合项仍保留原始 identifier。pointer* 的 pointerId 由浏览器
 * 跨指针类型分配、不冲突，原样转发不偏移。
 */
export const TOUCH_POINTER_ID_OFFSET = 1000;

const SUPPORTED_SET = new Set(SUPPORTED_INPUT_TYPES);
const KEYBOARD_SET = new Set(KEYBOARD_INPUT_TYPES);
const TOUCH_SET = new Set(TOUCH_INPUT_TYPES);
const POINTER_SET = new Set(POINTER_INPUT_TYPES);
const MOUSE_SET = new Set(MOUSE_INPUT_TYPES);

// Real TouchLists hold at most a handful of active touches; cap iteration so a
// hostile length (e.g. 2**31) cannot turn one event into a hang / OOM.
const MAX_TOUCH_ITEMS = 64;

function safeGet(obj, key) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function isObjectLike(value) {
  return value !== null && typeof value === 'object';
}

// Canonicalize -0 -> +0; pass every other finite number through unchanged.
function canonZero(value) {
  return value === 0 ? 0 : value;
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? canonZero(value) : fallback;
}

// Snapshot of a TouchList-like: entry objects still to be read via safeGet.
// Returns null when the list itself is unusable (absent, throwing length,
// non-integer/unsafe/negative length); [] when usable-but-empty.
function touchList(rawEv, key) {
  const list = safeGet(rawEv, key);
  if (!isObjectLike(list)) return null;
  const len = safeGet(list, 'length');
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) return null;
  if (len === 0) return [];
  const out = [];
  const limit = Math.min(len, MAX_TOUCH_ITEMS);
  for (let i = 0; i < limit; i += 1) {
    const t = safeGet(list, i);
    if (isObjectLike(t)) out.push(t);
  }
  return out;
}

// First usable touch entry (changedTouches preferred, then touches), read
// once and returned as the raw entry for safeGet-based field reads.
function pickTouch(rawEv) {
  const changed = safeGet(rawEv, 'changedTouches');
  if (isObjectLike(changed)) {
    const len = safeGet(changed, 'length');
    if (typeof len === 'number' && Number.isSafeInteger(len) && len > 0) {
      const first = safeGet(changed, 0);
      if (isObjectLike(first)) return first;
    }
  }
  const touches = safeGet(rawEv, 'touches');
  if (isObjectLike(touches)) {
    const len = safeGet(touches, 'length');
    if (typeof len === 'number' && Number.isSafeInteger(len) && len > 0) {
      const first = safeGet(touches, 0);
      if (isObjectLike(first)) return first;
    }
  }
  return null;
}

function defaultButtonsFor(type, button) {
  switch (type) {
    case 'pointerdown':
    case 'mousedown':
      if (button === 1) return 4;
      if (button === 2) return 2;
      if (button === 3) return 8;
      if (button === 4) return 16;
      return 1;
    case 'touchstart':
    case 'touchmove':
      return 1;
    default:
      return 0;
  }
}

function resolveTimestamp(rawEv, now) {
  const ts = safeGet(rawEv, 'timeStamp');
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return canonZero(ts);
  }
  if (typeof now === 'function') {
    let v;
    try {
      v = now();
    } catch {
      return 0;
    }
    return finiteOr(v, 0);
  }
  return finiteOr(now, 0);
}

function resolvePointerType(rawEv, type, isTouch) {
  if (isTouch) return 'touch';
  if (POINTER_SET.has(type)) {
    const pt = safeGet(rawEv, 'pointerType');
    return typeof pt === 'string' && pt ? pt : 'mouse';
  }
  if (MOUSE_SET.has(type)) return 'mouse';
  return null;
}

// Valid touch identifier: non-negative safe integer. Anything else (negative,
// fractional, NaN/Infinity, BigInt, Symbol, boxed Number) is dropped so the
// derived pointerId stays in the offset interval and cannot collide.
function validTouchIdentifier(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? canonZero(value)
    : undefined;
}

function mapTouchItem(t, left, top) {
  const cx = finiteOr(safeGet(t, 'clientX'), 0);
  const cy = finiteOr(safeGet(t, 'clientY'), 0);
  const item = {
    clientX: cx,
    clientY: cy,
    x: canonZero(cx - left),
    y: canonZero(cy - top),
  };
  const ident = validTouchIdentifier(safeGet(t, 'identifier'));
  if (ident !== undefined) item.identifier = ident;
  return item;
}

/**
 * 纯函数：把一条原生事件（鸭子类型）归一化为 HostInputEvent。
 * @param {object} rawEv 原生事件对象（至少含字符串 type）
 * @param {{ canvasRect?: { left?: number, top?: number, width?: number, height?: number }, now?: number | (() => number) }} [options]
 * @returns {object|null} HostInputEvent 或 null（未知/非法事件）
 */
export function normalizePointerLike(rawEv, options = {}) {
  if (!isObjectLike(rawEv)) return null;
  const type = safeGet(rawEv, 'type');
  if (typeof type !== 'string' || !SUPPORTED_SET.has(type)) return null;

  const opts = isObjectLike(options) ? options : {};
  const rawRect = safeGet(opts, 'canvasRect');
  const rect = isObjectLike(rawRect) ? rawRect : null;
  const left = rect ? finiteOr(safeGet(rect, 'left'), 0) : 0;
  const top = rect ? finiteOr(safeGet(rect, 'top'), 0) : 0;

  const isKey = KEYBOARD_SET.has(type);
  const isTouch = TOUCH_SET.has(type);
  const source = isTouch ? (pickTouch(rawEv) || rawEv) : rawEv;

  let x = 0;
  let y = 0;
  if (!isKey) {
    x = canonZero(finiteOr(safeGet(source, 'clientX'), 0) - left);
    y = canonZero(finiteOr(safeGet(source, 'clientY'), 0) - top);
  }

  const button = finiteOr(safeGet(source, 'button'), finiteOr(safeGet(rawEv, 'button'), 0));
  const buttons = finiteOr(safeGet(source, 'buttons'), finiteOr(safeGet(rawEv, 'buttons'), defaultButtonsFor(type, button)));

  const out = { type, x, y, button, buttons };

  if (isKey) {
    const k = safeGet(rawEv, 'key');
    const c = safeGet(rawEv, 'code');
    out.key = typeof k === 'string' ? k : '';
    out.code = typeof c === 'string' ? c : '';
  }
  if (type === 'wheel') {
    out.deltaX = finiteOr(safeGet(rawEv, 'deltaX'), 0);
    out.deltaY = finiteOr(safeGet(rawEv, 'deltaY'), 0);
    out.deltaMode = finiteOr(safeGet(rawEv, 'deltaMode'), 0);
  }

  out.ctrlKey = !!safeGet(rawEv, 'ctrlKey');
  out.shiftKey = !!safeGet(rawEv, 'shiftKey');
  out.altKey = !!safeGet(rawEv, 'altKey');
  out.metaKey = !!safeGet(rawEv, 'metaKey');

  const pointerType = resolvePointerType(rawEv, type, isTouch);
  if (pointerType !== null) out.pointerType = pointerType;

  if (POINTER_SET.has(type)) {
    const pid = safeGet(rawEv, 'pointerId');
    if (typeof pid === 'number' && Number.isFinite(pid)) {
      out.pointerId = canonZero(pid);
    }
    const primary = safeGet(rawEv, 'isPrimary');
    if (typeof primary === 'boolean') {
      out.isPrimary = primary;
    }
  } else if (isTouch) {
    const ident = validTouchIdentifier(safeGet(source, 'identifier'));
    if (ident !== undefined) {
      out.pointerId = TOUCH_POINTER_ID_OFFSET + ident;
    }
    const touches = touchList(rawEv, 'touches');
    if (touches !== null) {
      out.touches = touches.map((t) => mapTouchItem(t, left, top));
    }
    const changedTouches = touchList(rawEv, 'changedTouches');
    if (changedTouches !== null) {
      out.changedTouches = changedTouches.map((t) => mapTouchItem(t, left, top));
    }
  }

  out.timeStamp = resolveTimestamp(rawEv, safeGet(opts, 'now'));
  return out;
}

/**
 * 直接调用方用的多指展开辅助：一次 touchend/touchcancel 的 changedTouches 可能
 * 携带多个同时结束的触点（两指同时抬起，或系统打断时 touchcancel 一次取消全部
 * 活动触点），而 normalizePointerLike 只取一个触点作为顶层事件。本函数按
 * changedTouches 逐项展开为「一个触点一条」归一化事件（各带独立偏移 pointerId），
 * 避免其余触点永久停在按下/hover/active。changedTouches 缺失或为空时退回
 * touches[0] 的单条归一化；非 touch 事件按单条归一化结果返回（未知/非法返回空数组）。
 * BrowserHost 不订阅也不转发 touch*（规范触摸流是逐指针的 pointer*），无需本函数。
 * @param {object} rawEv 原生事件对象（鸭子类型）
 * @param {object} [options] 同 normalizePointerLike
 * @returns {object[]} 归一化 HostInputEvent 数组
 */
export function expandTouchChangedTouches(rawEv, options = {}) {
  if (!isObjectLike(rawEv)) return [];
  const type = safeGet(rawEv, 'type');
  if (typeof type !== 'string' || !SUPPORTED_SET.has(type)) return [];
  if (!TOUCH_SET.has(type)) {
    const out = normalizePointerLike(rawEv, options);
    return out ? [out] : [];
  }
  // Snapshot the changed-touch entries once (touchList fails closed to null
  // on an unusable list); each entry is then re-read via safeGet inside
  // normalizePointerLike, so a list mutated mid-expansion cannot inject
  // entries beyond the snapshot nor make the loop hang.
  const changed = touchList(rawEv, 'changedTouches');
  if (changed !== null && changed.length > 0) {
    const out = [];
    const touchesSnap = safeGet(rawEv, 'touches');
    const base = {
      type,
      touches: touchesSnap,
      button: safeGet(rawEv, 'button'),
      buttons: safeGet(rawEv, 'buttons'),
      ctrlKey: safeGet(rawEv, 'ctrlKey'),
      shiftKey: safeGet(rawEv, 'shiftKey'),
      altKey: safeGet(rawEv, 'altKey'),
      metaKey: safeGet(rawEv, 'metaKey'),
      timeStamp: safeGet(rawEv, 'timeStamp'),
    };
    for (const t of changed) {
      const single = { ...base, changedTouches: [t] };
      const normalized = normalizePointerLike(single, options);
      if (normalized) out.push(normalized);
    }
    return out;
  }
  const single = normalizePointerLike(rawEv, options);
  return single ? [single] : [];
}
