/**
 * 原生事件（Pointer / Mouse / Touch / Wheel / Keyboard）→ HostInputEvent 的纯函数归一化。
 *
 * 约束：
 * - 纯函数、零依赖、浏览器 / Node 均可运行；不访问任何全局 DOM 能力。
 * - 坐标一律换算为逻辑 CSS 像素：`clientX - canvasRect.left`、`clientY - canvasRect.top`，
 *   **绝不乘 DPR**（DPR 只影响后台绘制分辨率，不影响输入逻辑坐标）。
 * - 未知事件类型返回 null，由调用方决定忽略。
 * - 字段形状遵循 air-contracts/vnode-contract.mjs 的 HostInputEvent typedef：
 *   必填 type/x/y/button/buttons/timeStamp，可选 key/code/deltaY/ctrlKey/shiftKey/altKey/pointerId。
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

export const TOUCH_INPUT_TYPES = Object.freeze([
  'touchstart',
  'touchmove',
  'touchend',
]);

export const KEYBOARD_INPUT_TYPES = Object.freeze(['keydown', 'keyup']);

const SUPPORTED_SET = new Set(SUPPORTED_INPUT_TYPES);
const KEYBOARD_SET = new Set(KEYBOARD_INPUT_TYPES);
const TOUCH_SET = new Set(TOUCH_INPUT_TYPES);
const POINTER_SET = new Set(POINTER_INPUT_TYPES);

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function pickTouch(rawEv) {
  const changed = rawEv.changedTouches;
  if (changed && typeof changed === 'object' && typeof changed.length === 'number' && changed.length > 0) {
    return changed[0];
  }
  const touches = rawEv.touches;
  if (touches && typeof touches === 'object' && typeof touches.length === 'number' && touches.length > 0) {
    return touches[0];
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
  if (typeof rawEv.timeStamp === 'number' && Number.isFinite(rawEv.timeStamp)) {
    return rawEv.timeStamp;
  }
  if (typeof now === 'function') {
    return finiteOr(now(), 0);
  }
  return finiteOr(now, 0);
}

/**
 * 纯函数：把一条原生事件（鸭子类型）归一化为 HostInputEvent。
 * @param {object} rawEv 原生事件对象（至少含字符串 type）
 * @param {{ canvasRect?: { left?: number, top?: number, width?: number, height?: number }, now?: number | (() => number) }} [options]
 * @returns {object|null} HostInputEvent 或 null（未知/非法事件）
 */
export function normalizePointerLike(rawEv, options = {}) {
  if (!rawEv || typeof rawEv !== 'object') return null;
  const type = rawEv.type;
  if (typeof type !== 'string' || !SUPPORTED_SET.has(type)) return null;

  const opts = options && typeof options === 'object' ? options : {};
  const rect = opts.canvasRect && typeof opts.canvasRect === 'object' ? opts.canvasRect : {};
  const left = finiteOr(rect.left, 0);
  const top = finiteOr(rect.top, 0);

  const isKey = KEYBOARD_SET.has(type);
  const isTouch = TOUCH_SET.has(type);
  const source = isTouch ? (pickTouch(rawEv) || rawEv) : rawEv;

  let x = 0;
  let y = 0;
  if (!isKey) {
    x = finiteOr(source.clientX, 0) - left;
    y = finiteOr(source.clientY, 0) - top;
  }

  const button = finiteOr(source.button, finiteOr(rawEv.button, 0));
  const buttons = finiteOr(source.buttons, finiteOr(rawEv.buttons, defaultButtonsFor(type, button)));

  const out = { type, x, y, button, buttons };

  if (isKey) {
    out.key = typeof rawEv.key === 'string' ? rawEv.key : '';
    out.code = typeof rawEv.code === 'string' ? rawEv.code : '';
  }
  if (type === 'wheel') {
    out.deltaY = finiteOr(rawEv.deltaY, 0);
  }

  out.ctrlKey = !!rawEv.ctrlKey;
  out.shiftKey = !!rawEv.shiftKey;
  out.altKey = !!rawEv.altKey;

  if (POINTER_SET.has(type)) {
    if (typeof rawEv.pointerId === 'number' && Number.isFinite(rawEv.pointerId)) {
      out.pointerId = rawEv.pointerId;
    }
  } else if (isTouch) {
    if (typeof source.identifier === 'number' && Number.isFinite(source.identifier)) {
      out.pointerId = source.identifier;
    }
  }

  out.timeStamp = resolveTimestamp(rawEv, opts.now);
  return out;
}
