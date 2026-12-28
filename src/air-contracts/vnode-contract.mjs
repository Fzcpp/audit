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

/**
 * 跨模块脏级别契约（原 `src/contracts/dirty.mjs` 的唯一事实源）。
 *
 * 与上方 VNode 节点变更 `DIRTY`/`DIRTY_MASK`（`DIRTY_MASK === 255`）区分：
 * 本节的 `DIRTY_CLASS_MASK` 是补丁元数据 `dirtyClassMask` 位掩码
 * （bit0=LAYOUT、bit1=GEOM、bit2=FIELD），用于 `src/runtime/dirty.mjs`
 * DirtyTracker 通道、`tools/compiler/compile-templates.mjs` 与
 * `src/ir-loader/format.mjs`；`DIRTY_LEVEL` 是 `LayoutScheduler` 的序数等级枚举。
 *
 * THREE DIFFERENT REPRESENTATIONS EXIST IN THIS CODEBASE — NEVER MIX THEM:
 * 1. DIRTY_CLASS_MASK (bitmask): { NONE:0, LAYOUT:1, GEOM:2, FIELD:4, ALL:7 }.
 *    Used by patch metadata `dirtyClassMask` (bit0=LAYOUT, bit1=GEOM, bit2=FIELD)
 *    and by `src/runtime/dirty.mjs` DirtyTracker flags / channels, as well as
 *    `tools/compiler/compile-templates.mjs` and `src/ir-loader/format.mjs`.
 * 2. DIRTY_LEVEL (ordinal level enum): { CLEAN:0, FIELD:1, GEOM:2, LAYOUT:3 }.
 *    Used by `LayoutScheduler` for `record.dirtyLevel`, comparisons like
 *    `dirtyLevel >= DIRTY_LAYOUT`, and the `level` argument of
 *    `scheduler.markDirty(instanceId, level, ops)`.
 * 3. Scheduler-internal `record.dirtyMask` bit positions (NOT exported, private to
 *    `src/layout-scheduler/scheduler.mjs`): MASK_FIELD=1, MASK_GEOM=2, MASK_LAYOUT=4.
 *    Notice FIELD and LAYOUT are swapped relative to DIRTY_CLASS_MASK! Never write a
 *    DIRTY_CLASS_MASK value into `record.dirtyMask` from outside the scheduler.
 *
 * CRITICAL AMBIGUITY WARNING:
 * The integer `1` is BOTH `DIRTY_CLASS_MASK.LAYOUT` (bitmask: needs layout) AND
 * `DIRTY_LEVEL.FIELD` (level: field-only dirty, skip kernel layout)!
 * The integer `4` is `DIRTY_CLASS_MASK.FIELD` (bitmask: field-only) but is NOT a valid
 * DIRTY_LEVEL — passing raw `4` to `scheduler.markDirty(id, 4)` falls into its
 * `else` branch and triggers a LAYOUT flush (and `sendFull` when ops are empty).
 * Therefore never guess input semantics from numeric magnitude; always declare
 * `inputKind: 'mask' | 'level'` via `normalizeDirtyToMask`.
 *
 * The name `DIRTY_MASK` is already taken above by the union of the eight VNode
 * `DIRTY` bits (255), so the cross-module dirty-class bitmask is exported as
 * `DIRTY_CLASS_MASK` to avoid changing (or shadowing) that active contract.
 */
export const DIRTY_CLASS_MASK = Object.freeze({
  NONE: 0,
  LAYOUT: 1,
  GEOM: 2,
  FIELD: 4,
  ALL: 7,
});

export const DIRTY_LEVEL = Object.freeze({
  CLEAN: 0,
  FIELD: 1,
  GEOM: 2,
  LAYOUT: 3,
});

// Explicit conversion from a level to its single-channel canonical DIRTY_CLASS_MASK bit.
// Mirrors scheduler.mjs's private `maskFromLevel` single-bit structure (not a
// cumulative union of lower levels), expressed in canonical DIRTY_CLASS_MASK bit positions:
//   CLEAN(0) -> NONE(0), FIELD(1) -> FIELD(4), GEOM(2) -> GEOM(2), LAYOUT(3) -> LAYOUT(1).
// Because levelToMask returns a single channel bit, maskToLevel(levelToMask(l)) === l
// round-trips exactly for every valid level. Note LAYOUT is bit 1, NOT bit 4 or LAYOUT|GEOM.
const LEVEL_TO_CANONICAL_MASK = Object.freeze([
  DIRTY_CLASS_MASK.NONE,
  DIRTY_CLASS_MASK.FIELD,
  DIRTY_CLASS_MASK.GEOM,
  DIRTY_CLASS_MASK.LAYOUT,
]);

// Explicit conversion to scheduler-internal `record.dirtyMask` bits
// (MASK_FIELD=1, MASK_GEOM=2, MASK_LAYOUT=4). Exported ONLY for callers that must
// read/compare scheduler-private record.dirtyMask; never pass its result as a
// dirtyClassMask or DirtyTracker flag.
const LEVEL_TO_SCHEDULER_INTERNAL_MASK = Object.freeze([0, 1, 2, 4]);

export function isMask(value) {
  return Number.isInteger(value) && value >= 0 && value <= DIRTY_CLASS_MASK.ALL;
}

export function isLevel(value) {
  return Number.isInteger(value) && value >= DIRTY_LEVEL.CLEAN && value <= DIRTY_LEVEL.LAYOUT;
}

// Describe a rejected value without ever throwing: String() itself throws on
// null-prototype objects, and a hostile toString can throw anything.
function describeValue(value) {
  try {
    return String(value);
  } catch {
    return `<${typeof value}>`;
  }
}

// Read `options.inputKind` exactly once, through its OWN descriptor instead of a
// `[[Get]]` walk, and never let host accessors leak their own error type:
//  - A throwing getter, a Proxy whose get/getOwnPropertyDescriptor traps throw,
//    or a revoked Proxy must surface as the contract TypeError below, not the
//    host's raw error (whose type/message are arbitrary).
//  - Only an *own* `inputKind` counts: an inherited or polluted-prototype value
//    (e.g. `Object.create({ inputKind: 'mask' })`, or a stray
//    `Object.prototype.inputKind`) must not silently choose the semantics of
//    `1` (LAYOUT as mask vs FIELD as level). Declaring `inputKind: 'mask'`
//    means *this options object* says so.
//  - Non-object options (including functions, whose typeof is 'function') carry
//    no declaration. The null-prototype *value* graph is irrelevant here; a
//    null-prototype *options* object with an own `inputKind` still works.
// The descriptor `get`/`value` is evaluated exactly once into `inputKind`, so a
// flip-flop getter cannot remap the value between the check and the conversion.
function readInputKind(options, fnName) {
  let inputKind;
  try {
    if (options !== null && typeof options === 'object') {
      const descriptor = Object.getOwnPropertyDescriptor(options, 'inputKind');
      if (descriptor !== undefined) {
        inputKind = 'get' in descriptor ? descriptor.get.call(options) : descriptor.value;
      }
    }
  } catch {
    throw new TypeError(`${fnName}: options.inputKind must be explicitly "mask" or "level" (never inferred from value)`);
  }
  if (inputKind !== 'mask' && inputKind !== 'level') {
    throw new TypeError(`${fnName}: options.inputKind must be explicitly "mask" or "level" (never inferred from value)`);
  }
  return inputKind;
}

function assertMask(mask, label = 'mask') {
  // Use arithmetic range check via isMask, never `mask & ~7`, because JS bitwise
  // operators coerce to int32 and silently truncate multiples of 2**32 (e.g. 2**32 -> 0).
  if (!isMask(mask)) {
    throw new RangeError(`${label}: expected a DIRTY_CLASS_MASK bitmask integer in [0, 7], got ${describeValue(mask)}`);
  }
  // Canonicalize -0 to +0 so downstream SameValue/serialization never sees a negative zero mask.
  return mask === 0 ? 0 : mask;
}

function assertLevel(level, label = 'level') {
  if (!isLevel(level)) {
    throw new RangeError(`${label}: expected a DIRTY_LEVEL integer in [0, 3], got ${describeValue(level)}`);
  }
  return level === 0 ? 0 : level;
}

export function maskToLevel(mask) {
  assertMask(mask, 'maskToLevel');
  if ((mask & DIRTY_CLASS_MASK.LAYOUT) !== 0) return DIRTY_LEVEL.LAYOUT;
  if ((mask & DIRTY_CLASS_MASK.GEOM) !== 0) return DIRTY_LEVEL.GEOM;
  if ((mask & DIRTY_CLASS_MASK.FIELD) !== 0) return DIRTY_LEVEL.FIELD;
  return DIRTY_LEVEL.CLEAN;
}

export function levelToMask(level) {
  assertLevel(level, 'levelToMask');
  return LEVEL_TO_CANONICAL_MASK[level];
}

export function levelToSchedulerMask(level) {
  assertLevel(level, 'levelToSchedulerMask');
  return LEVEL_TO_SCHEDULER_INTERNAL_MASK[level];
}

export function schedulerMaskToLevel(mask) {
  if (!isMask(mask)) {
    throw new RangeError(`schedulerMaskToLevel: expected scheduler-internal bitmask in [0, 7], got ${describeValue(mask)}`);
  }
  if ((mask & 4) !== 0) return DIRTY_LEVEL.LAYOUT;
  if ((mask & 2) !== 0) return DIRTY_LEVEL.GEOM;
  if ((mask & 1) !== 0) return DIRTY_LEVEL.FIELD;
  return DIRTY_LEVEL.CLEAN;
}

// Force the caller to declare inputKind ('mask' or 'level'); returns canonical DIRTY_CLASS_MASK.
export function normalizeDirtyToMask(input, options) {
  // Read the own inputKind exactly once (see readInputKind): a getter that flips
  // between calls must not silently remap the value (1 is LAYOUT as mask but
  // FIELD as level), and a hostile options object must not leak host errors.
  const inputKind = readInputKind(options, 'normalizeDirtyToMask');
  if (inputKind === 'mask') {
    return assertMask(input, 'normalizeDirtyToMask(inputKind="mask")');
  }
  return levelToMask(input);
}

// Convenience counterpart: normalize a declared input to a DIRTY_LEVEL for LayoutScheduler.
export function normalizeDirtyToLevel(input, options) {
  const inputKind = readInputKind(options, 'normalizeDirtyToLevel');
  if (inputKind === 'level') {
    return assertLevel(input, 'normalizeDirtyToLevel(inputKind="level")');
  }
  return maskToLevel(input);
}
