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
 * - 公开面契约（ADR-037 零容错零回退）：字段 getter、Proxy trap、`canvasRect`
 *   读取或 `now()` 抛出的异常绝不吞掉或回退为默认值，统一包装为带 `code`
 *   （INPUT_TRANSFORM_FIELD_READ_FAILED / INPUT_TRANSFORM_NOW_FAILED）与
 *   `cause` 的 TypeError 抛出；非异常的未知/非法输入仍返回
 *   null（normalizePointerLike）/ []（expandTouchChangedTouches），缺失字段
 *   仍按规范默认值处理；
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

const POINTER_INPUT_TYPES = Object.freeze([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
]);

const MOUSE_INPUT_TYPES = Object.freeze([
  'mousedown',
  'mousemove',
  'mouseup',
]);

const TOUCH_INPUT_TYPES = Object.freeze([
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
]);

const KEYBOARD_INPUT_TYPES = Object.freeze(['keydown', 'keyup']);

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

function readField(obj, key) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try {
    return obj[key];
  } catch (err) {
    const wrapped = new TypeError(`input-transform: failed to read field "${String(key)}"`, { cause: err });
    wrapped.code = 'INPUT_TRANSFORM_FIELD_READ_FAILED';
    throw wrapped;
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

// Snapshot of a TouchList-like: entry objects still to be read via readField.
// Returns null when the list itself is absent or has a non-integer/unsafe/
// negative length; [] when usable-but-empty. Getter errors propagate.
function touchList(rawEv, key) {
  const list = readField(rawEv, key);
  if (!isObjectLike(list)) return null;
  const len = readField(list, 'length');
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) return null;
  if (len === 0) return [];
  const out = [];
  const limit = Math.min(len, MAX_TOUCH_ITEMS);
  for (let i = 0; i < limit; i += 1) {
    const t = readField(list, i);
    if (isObjectLike(t)) out.push(t);
  }
  return out;
}

// First usable touch entry (changedTouches preferred, then touches), read
// once and returned as the raw entry for readField-based field reads.
function pickTouch(rawEv) {
  const changed = readField(rawEv, 'changedTouches');
  if (isObjectLike(changed)) {
    const len = readField(changed, 'length');
    if (typeof len === 'number' && Number.isSafeInteger(len) && len > 0) {
      const first = readField(changed, 0);
      if (isObjectLike(first)) return first;
    }
  }
  const touches = readField(rawEv, 'touches');
  if (isObjectLike(touches)) {
    const len = readField(touches, 'length');
    if (typeof len === 'number' && Number.isSafeInteger(len) && len > 0) {
      const first = readField(touches, 0);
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
  const ts = readField(rawEv, 'timeStamp');
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return canonZero(ts);
  }
  if (typeof now === 'function') {
    let v;
    try {
      v = now();
    } catch (err) {
      const wrapped = new TypeError('input-transform: now() threw', { cause: err });
      wrapped.code = 'INPUT_TRANSFORM_NOW_FAILED';
      throw wrapped;
    }
    return finiteOr(v, 0);
  }
  return finiteOr(now, 0);
}

function resolvePointerType(rawEv, type, isTouch) {
  if (isTouch) return 'touch';
  if (POINTER_SET.has(type)) {
    const pt = readField(rawEv, 'pointerType');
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
  const cx = finiteOr(readField(t, 'clientX'), 0);
  const cy = finiteOr(readField(t, 'clientY'), 0);
  const item = {
    clientX: cx,
    clientY: cy,
    x: canonZero(cx - left),
    y: canonZero(cy - top),
  };
  const ident = validTouchIdentifier(readField(t, 'identifier'));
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
  const type = readField(rawEv, 'type');
  if (typeof type !== 'string' || !SUPPORTED_SET.has(type)) return null;

  const opts = isObjectLike(options) ? options : {};
  const rawRect = readField(opts, 'canvasRect');
  const rect = isObjectLike(rawRect) ? rawRect : null;
  const left = rect ? finiteOr(readField(rect, 'left'), 0) : 0;
  const top = rect ? finiteOr(readField(rect, 'top'), 0) : 0;

  const isKey = KEYBOARD_SET.has(type);
  const isTouch = TOUCH_SET.has(type);
  const source = isTouch ? (pickTouch(rawEv) || rawEv) : rawEv;

  let x = 0;
  let y = 0;
  if (!isKey) {
    x = canonZero(finiteOr(readField(source, 'clientX'), 0) - left);
    y = canonZero(finiteOr(readField(source, 'clientY'), 0) - top);
  }

  const button = finiteOr(readField(source, 'button'), finiteOr(readField(rawEv, 'button'), 0));
  const buttons = finiteOr(readField(source, 'buttons'), finiteOr(readField(rawEv, 'buttons'), defaultButtonsFor(type, button)));

  const out = { type, x, y, button, buttons };

  if (isKey) {
    const k = readField(rawEv, 'key');
    const c = readField(rawEv, 'code');
    out.key = typeof k === 'string' ? k : '';
    out.code = typeof c === 'string' ? c : '';
  }
  if (type === 'wheel') {
    out.deltaX = finiteOr(readField(rawEv, 'deltaX'), 0);
    out.deltaY = finiteOr(readField(rawEv, 'deltaY'), 0);
    out.deltaMode = finiteOr(readField(rawEv, 'deltaMode'), 0);
  }

  out.ctrlKey = !!readField(rawEv, 'ctrlKey');
  out.shiftKey = !!readField(rawEv, 'shiftKey');
  out.altKey = !!readField(rawEv, 'altKey');
  out.metaKey = !!readField(rawEv, 'metaKey');

  const pointerType = resolvePointerType(rawEv, type, isTouch);
  if (pointerType !== null) out.pointerType = pointerType;

  if (POINTER_SET.has(type)) {
    const pid = readField(rawEv, 'pointerId');
    if (typeof pid === 'number' && Number.isFinite(pid)) {
      out.pointerId = canonZero(pid);
    }
    const primary = readField(rawEv, 'isPrimary');
    if (typeof primary === 'boolean') {
      out.isPrimary = primary;
    }
  } else if (isTouch) {
    const ident = validTouchIdentifier(readField(source, 'identifier'));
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

  out.timeStamp = resolveTimestamp(rawEv, readField(opts, 'now'));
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
  const type = readField(rawEv, 'type');
  if (typeof type !== 'string' || !SUPPORTED_SET.has(type)) return [];
  if (!TOUCH_SET.has(type)) {
    const out = normalizePointerLike(rawEv, options);
    return out ? [out] : [];
  }
  // Snapshot the changed-touch entries once (touchList returns null for an
  // absent/non-integer-length list); each entry is then re-read via readField
  // inside normalizePointerLike, so a list mutated mid-expansion cannot inject
  // entries beyond the snapshot nor make the loop hang.
  const changed = touchList(rawEv, 'changedTouches');
  if (changed !== null && changed.length > 0) {
    const out = [];
    const touchesSnap = readField(rawEv, 'touches');
    const base = {
      type,
      touches: touchesSnap,
      button: readField(rawEv, 'button'),
      buttons: readField(rawEv, 'buttons'),
      ctrlKey: readField(rawEv, 'ctrlKey'),
      shiftKey: readField(rawEv, 'shiftKey'),
      altKey: readField(rawEv, 'altKey'),
      metaKey: readField(rawEv, 'metaKey'),
      timeStamp: readField(rawEv, 'timeStamp'),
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
