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

function touchList(rawEv, key) {
  const list = rawEv[key];
  if (!list || typeof list !== 'object' || typeof list.length !== 'number') return null;
  if (list.length === 0) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const t = list[i];
    if (t && typeof t === 'object') out.push(t);
  }
  return out;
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

function resolvePointerType(rawEv, type, isTouch) {
  if (isTouch) return 'touch';
  if (POINTER_SET.has(type)) {
    return typeof rawEv.pointerType === 'string' && rawEv.pointerType ? rawEv.pointerType : 'mouse';
  }
  if (MOUSE_SET.has(type)) return 'mouse';
  return null;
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
    out.deltaX = finiteOr(rawEv.deltaX, 0);
    out.deltaY = finiteOr(rawEv.deltaY, 0);
    out.deltaMode = finiteOr(rawEv.deltaMode, 0);
  }

  out.ctrlKey = !!rawEv.ctrlKey;
  out.shiftKey = !!rawEv.shiftKey;
  out.altKey = !!rawEv.altKey;
  out.metaKey = !!rawEv.metaKey;

  const pointerType = resolvePointerType(rawEv, type, isTouch);
  if (pointerType !== null) out.pointerType = pointerType;

  if (POINTER_SET.has(type)) {
    if (typeof rawEv.pointerId === 'number' && Number.isFinite(rawEv.pointerId)) {
      out.pointerId = rawEv.pointerId;
    }
    if (typeof rawEv.isPrimary === 'boolean') {
      out.isPrimary = rawEv.isPrimary;
    }
  } else if (isTouch) {
    if (typeof source.identifier === 'number' && Number.isFinite(source.identifier)) {
      out.pointerId = TOUCH_POINTER_ID_OFFSET + source.identifier;
    }
    const touches = touchList(rawEv, 'touches');
    if (touches !== null) {
      out.touches = touches.map((t) => {
        const item = {
          clientX: finiteOr(t.clientX, 0),
          clientY: finiteOr(t.clientY, 0),
          x: finiteOr(t.clientX, 0) - left,
          y: finiteOr(t.clientY, 0) - top,
        };
        if (typeof t.identifier === 'number' && Number.isFinite(t.identifier)) {
          item.identifier = t.identifier;
        }
        return item;
      });
    }
    const changedTouches = touchList(rawEv, 'changedTouches');
    if (changedTouches !== null) {
      out.changedTouches = changedTouches.map((t) => {
        const item = {
          clientX: finiteOr(t.clientX, 0),
          clientY: finiteOr(t.clientY, 0),
          x: finiteOr(t.clientX, 0) - left,
          y: finiteOr(t.clientY, 0) - top,
        };
        if (typeof t.identifier === 'number' && Number.isFinite(t.identifier)) {
          item.identifier = t.identifier;
        }
        return item;
      });
    }
  }

  out.timeStamp = resolveTimestamp(rawEv, opts.now);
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
  if (!rawEv || typeof rawEv !== 'object') return [];
  const type = rawEv.type;
  if (typeof type !== 'string' || !SUPPORTED_SET.has(type)) return [];
  if (!TOUCH_SET.has(type)) {
    const out = normalizePointerLike(rawEv, options);
    return out ? [out] : [];
  }
  const changed = rawEv.changedTouches;
  if (changed && typeof changed === 'object' && typeof changed.length === 'number' && changed.length > 0) {
    const out = [];
    for (let i = 0; i < changed.length; i += 1) {
      const t = changed[i];
      if (!t || typeof t !== 'object') continue;
      const single = {
        type,
        changedTouches: [t],
        touches: rawEv.touches,
        button: rawEv.button,
        buttons: rawEv.buttons,
        ctrlKey: rawEv.ctrlKey,
        shiftKey: rawEv.shiftKey,
        altKey: rawEv.altKey,
        metaKey: rawEv.metaKey,
        timeStamp: rawEv.timeStamp,
      };
      const normalized = normalizePointerLike(single, options);
      if (normalized) out.push(normalized);
    }
    return out;
  }
  const single = normalizePointerLike(rawEv, options);
  return single ? [single] : [];
}
