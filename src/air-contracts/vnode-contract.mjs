/**
 * 纯 JS Virtual DOM（VNode）与脏通知契约。
 *
 * 铁律：引擎运行时核心严禁依赖 DOM——禁止 getComputedStyle、document、HTMLElement、elementFromPoint；
 * 原游戏 JS 直接跑在内存虚拟节点树上，不改游戏源码。
 */

/**
 * @typedef {Object} VNodeShape
 * @property {number} nodeId - 稳定节点 id（非负整数，文档内唯一）。
 * @property {string} tagName - 大写标签名（如 'DIV'、'SPAN'；虚拟根节点可用 '#DOCUMENT' / '#FRAGMENT'）。
 * @property {object|null} parentNode - 父 VNode（VNodeShape）或 null。
 * @property {Array<VNodeShape>} childNodes - 有序子 VNode 数组（可变长度，仅通过 shim 方法变更）。
 * @property {string} textContent - 文本内容聚合/存取（文本节点或 setter 语义与浏览器一致）。
 * @property {string} className - class 属性字符串映射（与 classList 同步）。
 * @property {Map<string, string>|Object<string, string>} attributes - 属性表（Map 或 plain object，实现二选一并保持行为一致）。
 * @property {Object<string, string|number>} style - 行内样式对象（支持 cssText / setProperty / 驼峰属性约定）。
 * @property {number} flags - 节点内部标志位（与 NODE_FLAGS / 运行时内部位掩码对齐）。
 */

/**
 * @typedef {Object} DirtyRecord
 * @property {VNodeShape|object} node - 发生变更的 VNode 引用。
 * @property {number} mask - DIRTY 位掩码组合（按位或合并）。
 */

/**
 * @callback DirtyBatchCallback
 * @param {Array<DirtyRecord>} batch - 合并后的脏记录批次（同一 node 多条变更按位或合并 mask）。
 */

/**
 * 虚拟文档脏订阅接口约定（由 platform/document shim 提供）：
 *
 * - `onDirtyBatch(cb: DirtyBatchCallback): () => void` —— Runtime 通过它订阅脏批次，返回取消订阅函数。
 * - **合并时机**：脏批次在一次 rAF（`requestAnimationFrame`）帧开始前合并交付**一次**；
 *   同一帧内对同一 node 的多次写入合并为单条 `{ node, mask: maskOrAll }`。
 * - **重入安全**：`cb` 执行期间若再次触发 VNode 变更，**不得**在当前调用栈同步重入 `cb`，
 *   而是并入下一批次在下一帧 rAF 前交付；取消订阅后不再收到回调。
 * - 挂载首帧允许通过同步初始构建建立基线，之后的变更一律走 `onDirtyBatch` 增量回路。
 */

/**
 * 宿主输入事件（虚拟文档事件接口；坐标已全部换算为逻辑 CSS px）。
 *
 * @typedef {Object} HostInputEvent
 * @property {string} type - 事件类型（'pointerdown' | 'pointermove' | 'pointerup' | 'click' | 'wheel' | 'keydown' | 'keyup' 等）。
 * @property {number} x - 逻辑 CSS px 横坐标。
 * @property {number} y - 逻辑 CSS px 纵坐标。
 * @property {number} button - 主按键（0 左键 / 1 中键 / 2 右键）。
 * @property {number} buttons - 当前按下按键位掩码。
 * @property {string} [key] - 键盘 key 值（键盘事件提供）。
 * @property {string} [code] - 键盘 code 值（键盘事件提供）。
 * @property {number} [deltaX] - 滚轮横向增量（wheel 事件提供）。
 * @property {number} [deltaY] - 滚轮纵向增量（wheel 事件提供）。
 * @property {boolean} [ctrlKey] - Ctrl 修饰键状态。
 * @property {boolean} [shiftKey] - Shift 修饰键状态。
 * @property {boolean} [altKey] - Alt 修饰键状态。
 * @property {number} [pointerId] - 指针 id（pointer 事件提供，多点触控区分）。
 * @property {number} timeStamp - 事件时间戳（ms，单调时钟）。
 */

export const DIRTY = Object.freeze({
  TEXT: 1,
  ATTR: 2,
  CLASS: 4,
  STYLE: 8,
  CHILD_LIST: 16,
  REMOVE: 32,
  SUBTREE: 64,
  PSEUDO_CLASS: 128,
});

export const DIRTY_MASK = Object.freeze(
  Object.values(DIRTY).reduce((acc, bit) => acc | bit, 0),
);

export const HOST_INPUT_EVENT_REQUIRED_FIELDS = Object.freeze([
  'type',
  'x',
  'y',
  'button',
  'buttons',
  'timeStamp',
]);

export const HOST_INPUT_EVENT_OPTIONAL_FIELDS = Object.freeze([
  'key',
  'code',
  'deltaX',
  'deltaY',
  'ctrlKey',
  'shiftKey',
  'altKey',
  'pointerId',
]);

function describeDirtyMaskValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

function normalizeDirtyMaskOperand(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected a finite number dirty mask, got ${describeDirtyMaskValue(value)}`);
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected a non-negative integer dirty mask, got ${describeDirtyMaskValue(value)}`);
  }
  return value === 0 ? 0 : value;
}

/**
 * 纯函数：合并两个 DIRTY 位掩码并裁剪到已知位。
 *
 * 操作数必须是有限非负整数（`number`）；非有限/非数字抛 `TypeError`，
 * 非整数或负数抛 `RangeError`——静默截断/强转会把损坏的掩码变成
 * `TEXT` 或全脏位，掩盖调用方错误并错误触发/丢失失效。超出
 * `DIRTY_MASK` 的未知位按上位裁剪（与既有契约一致），`-0` 规范为 `+0`。
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export function mergeDirtyMask(a, b) {
  const left = normalizeDirtyMaskOperand(a, 'mergeDirtyMask(a)');
  const right = normalizeDirtyMaskOperand(b, 'mergeDirtyMask(b)');
  return (left | right) & DIRTY_MASK;
}
