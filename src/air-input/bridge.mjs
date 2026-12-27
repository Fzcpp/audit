/**
 * air-input 输入桥：消费 HostInputEvent（platform.onInput 或显式 handleInput），
 * 经命中测试、层叠排序与指针捕获把事件投递到 air-vnode 事件系统，并同步伪类/焦点状态。
 * 纯 JS、零外部依赖；仅从 `../air-vnode/events.mjs` 引入 VEvent，其余依赖为同目录纯函数模块
 * （样式/层叠契约常量来自 `../air-contracts/style-contract.mjs`），不触达任何宿主能力，浏览器与 Node 均可运行。
 *
 * ## 坐标与视口
 * - HostInputEvent 的 `x`/`y` 是逻辑 CSS px（air-platform/input-transform 已减去 canvas 原点，不乘 DPR）；
 *   桥默认按 doc 逻辑坐标原样使用（DPR 只影响后台绘制分辨率，不缩放输入坐标）。
 * - `viewportToDocument(x, y, { viewport, event })` 可把 canvas 坐标映射到 doc 坐标（例如宿主把
 *   物理像素坐标除以 `viewport.dpr`，或做相机/缩放变换）；返回 `{x,y}` 或 `[x,y]`。
 *   返回 null/undefined/非有限值时视为「文档之外」：命中测试失败、hover 清空，坐标事件仍以根元素
 *   （`documentElement`，否则 `body`/doc）为目标派发，便于文档级监听观察。
 * - 视口解析顺序：`options.getViewport()` → `options.viewport`（函数或对象）→ `platform.getViewport()` →
 *   `{ width: 0, height: 0, dpr: 1 }`；每次需要时实时读取。
 *
 * ## 命中与层叠
 * 见 hit-test.mjs：布局矩形经 `options.getLayoutOf(node)` 或节点 `_layoutRect()`/`getBoundingClientRect()`
 * 与 `doc._layoutProvider` 读取；非零 zIndex 开启层叠上下文，按 [负 z → 常规流 → 正 z] + 前序树序决胜。
 * 无命中时事件目标回退为根元素；文本节点命中上溯到父元素。
 *
 * ## 变换命中（transform）
 * - 节点变换来自样式：`getStyleOf` 返回的普通样式对象 `transform`（矩阵/字符串）/`transformRef`，或
 *   StyleRecord（`node.styleRecord`）的 `TRANSFORM_REF` 句柄经 `options.sideTables`（对象或返回对象的函数）
 *   或 `options.getSideTables()` 解析（侧表键 `transform` / `transforms`：数组、TypedArray、Map、对象或函数）。
 *   每次命中测试实时解析 `getSideTables()`，便于样式解析器逐帧更新侧表。桥选项未提供侧表时回退到
 *   文档级 `doc._transformSideTables`（对象或返回对象的函数）；显式选项始终优先。
 * - 指针坐标先按节点变换的逆映射回未变换文档空间再判定布局盒（旋转/缩放/平移/斜切/矩阵组合精确判定，
 *   transform-origin 缺省 50% 50% 盒中心）；节点 `clipRect` 经变换后 AABB 与祖先裁剪求交；z-index 层叠、
 *   pointer-events 穿透、visibility 与文本上溯规则不变；无变换/恒等矩阵沿用原路径（结果不变）。
 * - 事件 `x`/`y` 与 `getState().lastHit.x/y` 始终是文档坐标（不因变换改写事件坐标）。
 *
 * ## 鼠标 / 指针双通道策略（显式声明）
 * - 指针事件是主通道：`pointerdown/move/up/cancel` 先按 air-vnode 事件系统派发（capture → target → bubble）。
 * - 当指针 `pointerType` 为 `mouse`（缺省）或 `pen` 且 `options.compatMouse !== false` 时，在主指针事件之后
 *   合成兼容鼠标事件：`pointerdown→mousedown`、`pointermove→mousemove`、`pointerup→mouseup`。
 *   - 主 `pointerdown` 调用 `preventDefault()` 后，该次按压序列的兼容鼠标事件被抑制；
 *     兼容鼠标事件上的 `preventDefault()` 不影响指针通道与 click 合成（它们是只读观察通道）。
 *   - `pointerType === 'touch'` 的指针事件不合成兼容鼠标事件。
 * - 显式到达的 `mousedown/move/up` 直接派发；若与刚合成的兼容鼠标事件同 `type/timeStamp/x/y/button`
 *   则视为宿主重复投递并忽略（计入 `stats.suppressedDuplicates`）。
 * - 事件类型缺省 `pointerType`：`pointer*`/`mouse*` 为 `mouse`，`touch*` 为 `touch`。
 *
 * ## 触摸 → 指针映射（显式声明）
 * - `touchstart/touchmove/touchend/touchcancel` 映射为 `pointerdown/pointermove/pointerup/pointercancel`，
 *   `pointerType: 'touch'`，`pointerId` 依次取 HostInputEvent 的 `pointerId`、原始触摸 `identifier`，
 *   再否则 0。原始 touch* 事件不重复派发。
 * - 触摸抬起（tap）在位移阈值内且 down/up 同目标时同样合成 click；触摸不产生兼容鼠标事件。
 * - 触摸的隐式指针捕获（Pointer Events 规范）：`pointerdown` 后该触摸点位被隐式捕获到按下
 *   目标，直到抬起/取消；后续 `pointermove`/`pointerup`/`pointercancel` 重定向到捕获目标。
 *   显式 `setPointerCapture` 覆盖隐式捕获；显式捕获被释放（`releasePointerCapture`、捕获节点
 *   脱离文档、或新 `pointerdown` 抢占）后，该次按压剩余部分不再回退隐式捕获而是裸命中
 *   （与规范「释放即结束捕获」一致，`hasPointerCapture` 亦随之变假）；直接对仅隐式捕获
 *   调用 `releasePointerCapture` 同样结束隐式捕获。隐式捕获生效期间再次 `setPointerCapture`
 *   仍可重新建立显式捕获。隐式捕获不派发 `got`/`lostpointercapture`，
 *   仅影响重定向口径（`stats.implicitCaptures` 计数）。
 * - 多指批次：单条 `touch*` 事件携带非空 `changedTouches` 数组时逐触点展开为多条指针事件
 *   （`touchstart`→多 `pointerdown`、`touchend/cancel`→多 `pointerup/pointercancel`）；
 *   仅含一个触点时同样展开（以该触点自身 identifier 与坐标为准，不采信可能不一致的顶层字段）。
 *   `handleInput` 返回值取首条失败即 false 的聚合口径（任一子事件被阻止则整体 false）。
 *   无 `changedTouches` 时回退单触点路径（顶层 identifier/x/y）。
 * - 平台契约依赖（air-platform 侧由 M536 处理）：当前 `air-platform/input-transform` 的
 *   `normalizePointerLike` 尚未透传 `pointerType`/`metaKey`/`deltaX`/`deltaMode`，`BrowserHost` 也只订阅
 *   `pointer*`/`wheel`/`key*` 而未转发 `touch*`。因此在平台补齐前，经真实 `BrowserHost` 到达的触摸会因
 *   缺少 `pointerType` 被当作 `mouse`（并按鼠标策略合成兼容鼠标事件）。本桥对直接传入带
 *   `pointerType: 'touch'` 的 `pointer*` 或 `touch*` 事件已按下列触摸策略处理；不在本桥内伪造平台字段。
 *
 * ## contextmenu 合成
 * - 右键（button 2）的 `pointerdown` / `mousedown`（mouse/pen 指针，未被阻止）之后向同一目标
 *   派发 `contextmenu`（bubbles/cancelable，button 2 / buttons 2）。触摸不产生 contextmenu。
 *   派发顺序：pointerdown → mousedown → contextmenu。外部直接投递的 `contextmenu` 输入事件
 *   也被接受并直派（与 wheel 同口径，不查按压记录）。
 * - `contextmenu` 与主按压事件的 `handleInput` 返回值互不影响：contextmenu 的
 *   `preventDefault()` 只体现在 contextmenu 自身的派发结果中，不计入主事件统计通道。
 *
 * ## click 合成
 * - 主按键（button 0）在 `pointerup` 时：若按下期间未超过 `clickThresholdPx`（默认 4px，按 doc 坐标的
 *   欧氏距离；移动过程中任一点超过阈值即永久标记 moved）、down/up 目标一致（或指针捕获生效时以捕获
 *   目标为准）、且 `pointerdown` 与 `pointerup` 都未被 `preventDefault()`，则在 `pointerup`（以及兼容
 *   `mouseup`）之后向 click 目标派发 `click`（bubbles/cancelable，`detail` 连续计数）。
 * - 显式鼠标通道的 `mousedown→mouseup` 使用同一规则合成 click；`detail` 在同一目标、`clickIntervalMs`
 *   （默认 500ms）内且与上次点击落点距离 ≤ 阈值时递增，否则重置为 1。
 *
 * ## 伪类与焦点
 * - hover：鼠标/笔的 `pointermove`/`pointerdown`/`mousemove`/`mousedown` 同步 `:hover` 到目标祖先链
 *   （含根元素）；指针捕获生效期间（鼠标/笔）hover 目标跟随捕获目标而非指针下的原始命中；
 *   `pointerup`/`pointercancel` 释放捕获后按释放点映射坐标的命中重新计算（落空则清空）。
 *   触摸按每个活动触摸指针记录当前目标：捕获生效时为捕获目标，否则为最近一次 down/move 的命中目标；
 *   触摸悬停取最近更新且仍有目标的活动触摸，触摸抬起/取消后回退到剩余触摸的目标，无剩余则清空
 *   （鼠标/笔 hover 链独立保留，此时恢复显示）。无命中且无捕获时 hover 清空。
 * - active：所有按下中的指针/鼠标按压目标祖先链并集同步 `:active`；按压释放/取消/断开时回收。
 * - focus：主按键（button 0 或触摸）`pointerdown`/`mousedown` 未被阻止时，把焦点移到命中目标的最近可聚焦
 *   祖先（含自身），无则让当前焦点元素失焦；派发 `blur`/`focus`（不冒泡、不可取消）并同步 `:focus`。
 *   焦点切换时对前一焦点元素无条件调用 `doc.setPseudoState(prev, 'focus', false)`（即使其 `_pseudo`
 *   未含 `focus`，例如外部 `node.focus()` 只改了 `activeElement`），保证 `:focus` 依赖样式获得
 *   `DIRTY.PSEUDO_CLASS`。桥会跟踪自己设置过 `focus` 伪类的元素：只要仍有被跟踪元素，就在文档上挂捕获阶段
 *   的 `blur`/`focus` 监听，使外部 `node.blur()/focus()` 即时对账；每个被处理的输入与焦点切换也会对账。
 *   仅桥驱动的焦点切换（指针按压、Tab）在不冒泡的 `blur`/`focus` 之后附加冒泡的
 *   `focusout`/`focusin`（不可取消，`relatedTarget` 与对应事件一致；`focusout` 仅当焦点不归属
 *   原元素时派发，避免重入改焦后过期）。已知边界：桥外的程序化 `node.focus()/blur()` 只发不冒泡
 *   事件，桥不为其合成 `focusin`/`focusout`（文档捕获观察仅做 `:focus` 伪类对账；给外部调用补齐
 *   冒泡对偶需基于真实 `activeElement` 跳变跟踪的后续任务）。
 *   外部 `node.blur()/focus()` 或直接改 `doc.activeElement` 留下的过期 `focus` 伪类会被清除并入脏队列；
 *   跟踪集合清空或 `dispose()` 时移除该监听。
 * - 伪类同步一律走 `doc.setPseudoState(node, name, active)`（入队 `DIRTY.PSEUDO_CLASS` 脏位），
 *   hover/active 仅在集合进出时调用；`:focus` 的清除通知例外（见上）。
 *
 * ## 滚轮
 * - `wheel` 命中测试后向目标派发 `wheel`（bubbles/cancelable，含 `deltaX/deltaY/deltaMode` 与修饰键），
 *   无命中回退根元素；不改变 hover/active/焦点，不合成兼容鼠标事件。
 * - 原始 `deltaX/deltaY/deltaMode` 原样透传（浏览器规范口径）；需要逻辑像素增量时调用
 *   `normalizeWheelDeltas(deltaX, deltaY, deltaMode, viewport)`（行 ×16、页 ×视口尺寸）。
 *
 * ## 键盘
 * - `keydown`/`keyup` 派发到 `doc.activeElement`（须可聚焦），否则回退 `doc.body`；事件冒泡到文档与
 *   `doc.defaultView`（经 air-vnode events.mjs 的 defaultView 路径）。
 * - `Tab` / `Shift+Tab`（keydown 未被阻止时）：按 Tab 顺序循环移动焦点（正值 tabindex 优先，其后 DOM 序；
 *   跳过 disabled/hidden/样式隐藏与负 tabindex），派发 blur/focus 并同步 `:focus`。
 * - `Enter` / 空格（keydown 未被阻止且非 repeat）在可激活的焦点元素（button、按钮型 input、
 *   带 href 的 a/area、summary、role=button）上合成 click（`detail: 0`、`fromKeyboard: true`）。
 *
 * ## 指针捕获
 * - 显式释放触摸按压上的捕获后隐式捕获不再复活（见上文触摸映射），下文「后续重定向」
 *   恒指「显式捕获存活期间」。
 * - `bridge.setPointerCapture(pointerId, node)` / `releasePointerCapture(pointerId, node?)` /
 *   `hasPointerCapture(pointerId, node?)`；被指针派发路径触及的元素也会惰性获得同名便捷方法
 *   （如 `event.target.setPointerCapture(event.pointerId)`），dispose 时按安装前保存的自有属性描述符
 *   恢复节点（原本没有的删除，原本已有的恢复原描述符）；三种方法本已齐全的节点不接管。
 *   宽严口径：允许在按压之外预置/切换捕获（不抛 NotFoundError）；节点未接入文档或 pointerId 非法返回
 *   false；`releasePointerCapture(pointerId, node)` 的 node 与当前捕获元素不符时返回 false（不抛错）。
 * - 捕获生效时，该 pointerId 后续 `pointermove/pointerup/pointercancel` 一律重定向到捕获元素；
 *   捕获元素脱离文档则自动释放。捕获设置/释放/自动释放派发 `gotpointercapture`/`lostpointercapture`
 *   （bubbles=true, cancelable=false，按树冒泡到文档与 defaultView）。`pointerup`/`pointercancel` 后的
 *   自动释放、同 pointerId 新 `pointerdown` 抢占、捕获节点脱离文档后的惰性释放、`disconnect()` 与
 *   `dispose()` 清理捕获都走同一释放路径派发 `lostpointercapture`。例外：捕获节点已脱离文档时
 *   `lostpointercapture` 按规范改在文档上派发（不投递到脱离节点）；节点不可派发或捕获通知嵌套超过
 *   深度上限时跳过派发。
 *
 * ## 返回值约定
 * - `handleInput(event)` 返回 true 表示事件类型被识别、已按上述策略处理且主事件未被 `preventDefault()`；
 *   返回 false 表示入参非法、类型未知、重复鼠标事件被忽略、主事件被 `preventDefault()` 或桥已 dispose。
 *   被抑制的兼容鼠标事件、点击合成结果与明细统计见 `getState().stats`。
 * - `connect()` / `disconnect()` / `dispose()` 首次生效返回 true，重复或已终止状态返回 false。
 *
 * ## 生命周期
 * - `connect()` 订阅 `platform.onInput`（重复调用返回 false）；`disconnect()` 取消订阅并清理瞬态状态
 *   （按压表、捕获、hover/active 伪类），可再次 connect。
 * - `dispose()` 终止：断开订阅、清理瞬态状态并移除安装到节点上的捕获便捷方法；之后 `handleInput`
 *   返回 false、`connect` 返回 false（不抛错）。
 * - `getState()` 返回状态与统计快照（数组与统计对象均为副本，修改返回值不影响桥内部状态）。
 */

import { VEvent } from '../air-vnode/events.mjs';
import {
  elementChainOf, normalizeViewport,
} from './geometry.mjs';
import {
  defaultGetLayoutOf, defaultStyleOfNode, hitTestDocument, readStyleInfo,
} from './hit-test.mjs';
import {
  isActivatableElement, isFocusableElement, nearestFocusable, nextTabTarget,
} from './focus.mjs';

export const DEFAULT_CLICK_THRESHOLD_PX = 4;
export const DEFAULT_CLICK_INTERVAL_MS = 500;
export const COMPAT_MOUSE_POINTER_TYPES = Object.freeze(['mouse', 'pen']);
export const POINTER_EVENT_TYPES = Object.freeze(['pointerdown', 'pointermove', 'pointerup', 'pointercancel']);
export const MOUSE_EVENT_TYPES = Object.freeze(['mousedown', 'mousemove', 'mouseup']);
export const TOUCH_EVENT_TYPES = Object.freeze(['touchstart', 'touchmove', 'touchend', 'touchcancel']);
export const TOUCH_TO_POINTER_MAP = Object.freeze({
  touchstart: 'pointerdown',
  touchmove: 'pointermove',
  touchend: 'pointerup',
  touchcancel: 'pointercancel',
});
export const BRIDGE_INPUT_TYPES = Object.freeze([
  ...POINTER_EVENT_TYPES,
  ...MOUSE_EVENT_TYPES,
  ...TOUCH_EVENT_TYPES,
  'wheel',
  'contextmenu',
  'keydown',
  'keyup',
]);

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function distanceBetween(ax, ay, bx, by) {
  const dx = ax - bx;
  const dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
}

function defaultButtonsFor(phase, button) {
  if (phase === 'pointerdown' || phase === 'mousedown') {
    if (button === 1) return 4;
    if (button === 2) return 2;
    if (button === 3) return 8;
    if (button === 4) return 16;
    return 1;
  }
  return 0;
}

function defineHiddenMethod(target, name, value) {
  Object.defineProperty(target, name, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

function isMouseCompatiblePointer(pointerType, compatEnabled) {
  return compatEnabled && COMPAT_MOUSE_POINTER_TYPES.includes(pointerType);
}

/**
 * 创建 air-input 输入桥。
 * @param {{
 *   doc: object,
 *   platform?: object,
 *   viewport?: object|(() => object),
 *   getViewport?: () => object,
 *   getLayoutOf?: (node: object) => any,
 *   getStyleOf?: (node: object) => any,
 *   boxExtrasOf?: (node: object) => any,
 *   getBoxExtras?: (node: object) => any,
 *   sideTables?: object | (() => object),
 *   getSideTables?: () => object,
 *   viewportToDocument?: (x: number, y: number, ctx: { viewport: object, event: any }) => any,
 *   clickThresholdPx?: number,
 *   clickIntervalMs?: number,
 *   compatMouse?: boolean,
 *   now?: () => number,
 * }} [options]
 */
export function createAirInputBridge(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const doc = opts.doc;
  if (!doc || typeof doc !== 'object') {
    throw new TypeError('createAirInputBridge requires { doc }');
  }
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const clickThresholdPx = nonNegativeNumber(opts.clickThresholdPx, DEFAULT_CLICK_THRESHOLD_PX);
  const clickIntervalMs = nonNegativeNumber(opts.clickIntervalMs, DEFAULT_CLICK_INTERVAL_MS);
  const compatEnabled = opts.compatMouse !== false;
  const customLayoutOf = typeof opts.getLayoutOf === 'function' ? opts.getLayoutOf : null;
  const customStyleOf = typeof opts.getStyleOf === 'function' ? opts.getStyleOf : null;
  const viewportToDocument = typeof opts.viewportToDocument === 'function' ? opts.viewportToDocument : null;
  const getSideTablesOption = typeof opts.getSideTables === 'function' ? opts.getSideTables : null;
  const sideTablesOption = opts.sideTables !== undefined ? opts.sideTables : null;
  const boxExtrasOption = typeof opts.boxExtrasOf === 'function'
    ? opts.boxExtrasOf
    : (typeof opts.getBoxExtras === 'function' ? opts.getBoxExtras : null);

  const stats = {
    received: 0, handled: 0, ignored: 0, invalid: 0, errors: 0,
    pointerdown: 0, pointermove: 0, pointerup: 0, pointercancel: 0,
    mousedown: 0, mousemove: 0, mouseup: 0,
    touchstart: 0, touchmove: 0, touchend: 0, touchcancel: 0,
    wheel: 0, contextmenu: 0, keydown: 0, keyup: 0,
    clicks: 0, keyboardClicks: 0, compatMouse: 0, suppressedDuplicates: 0,
    hitTests: 0, hits: 0, misses: 0,
    focusChanges: 0, blurChanges: 0, tabMoves: 0,
    captureSets: 0, captureReleases: 0, implicitCaptures: 0,
    connects: 0, disconnects: 0, disposes: 0,
  };

  const state = {
    connected: false,
    disposed: false,
    unsubscribe: null,
    presses: new Map(),
    captures: new Map(),
    // 显式捕获曾在当前触摸按压上建立又释放的 pointerId：该次按压剩余部分禁止回退隐式捕获。
    implicitSuppressed: new Set(),
    pointerTypes: new Map(),
    duplicateMouse: new Map(),
    captureApi: new Map(),
    lastHit: null,
    lastClick: null,
    lastEvent: null,
  };
  let hoverSet = new Set();
  let hoverChain = [];
  let mouseHoverChain = [];
  const touchHoverOrder = [];
  const bridgeFocusNodes = new Set();
  let focusObserverAttached = false;
  let syntheticFocusPairDepth = 0;
  let activeSet = new Set();
  let activeChain = [];
  let captureNoticeDepth = 0;

  // ---- 时钟 / 视口 / 样式 / 布局 ----
  function now() {
    try {
      if (typeof opts.now === 'function') {
        const t = opts.now();
        if (typeof t === 'number' && Number.isFinite(t)) return t;
      }
      if (platform && typeof platform.now === 'function') {
        const t = platform.now();
        if (typeof t === 'number' && Number.isFinite(t)) return t;
      }
    } catch {
      stats.errors += 1;
    }
    return Date.now();
  }

  function resolveViewport() {
    try {
      if (typeof opts.getViewport === 'function') return normalizeViewport(opts.getViewport());
      if (typeof opts.viewport === 'function') return normalizeViewport(opts.viewport());
      if (opts.viewport && typeof opts.viewport === 'object') return normalizeViewport(opts.viewport);
      if (platform && typeof platform.getViewport === 'function') return normalizeViewport(platform.getViewport());
    } catch {
      stats.errors += 1;
    }
    return normalizeViewport(null);
  }

  function resolveSideTables() {
    try {
      if (getSideTablesOption) {
        const tables = getSideTablesOption();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (typeof sideTablesOption === 'function') {
        const tables = sideTablesOption();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (sideTablesOption && typeof sideTablesOption === 'object') return sideTablesOption;
    } catch {
      stats.errors += 1;
    }
    // 文档级侧表回退（附加式）：桥选项未提供侧表时读取 doc._transformSideTables
    // （对象或返回对象的函数），与 hitTestDocument 的入参回退保持同一契约。
    try {
      const attached = doc._transformSideTables;
      if (typeof attached === 'function') {
        const tables = attached();
        return tables && typeof tables === 'object' ? tables : null;
      }
      if (attached && typeof attached === 'object') return attached;
    } catch {
      stats.errors += 1;
    }
    return null;
  }

  function styleOf(node) {
    if (customStyleOf) {
      try {
        return customStyleOf(node);
      } catch {
        stats.errors += 1;
        return null;
      }
    }
    return defaultStyleOfNode(node);
  }

  function styleInfoOf(node) {
    return readStyleInfo(styleOf(node));
  }

  function isStyleExcluded(node) {
    const info = styleInfoOf(node);
    return info.displayNone || info.visibilityHidden;
  }

  function layoutOf(node) {
    try {
      return customLayoutOf ? customLayoutOf(node) : defaultGetLayoutOf(doc, node);
    } catch {
      stats.errors += 1;
      return null;
    }
  }

  function boxExtrasOf(node) {
    if (!boxExtrasOption) return null;
    try {
      const extras = boxExtrasOption(node);
      return extras && typeof extras === 'object' ? extras : null;
    } catch {
      stats.errors += 1;
      return null;
    }
  }

  function mapCoordinates(rawX, rawY, rawEvent) {
    if (!viewportToDocument) return { x: rawX, y: rawY };
    let mapped;
    try {
      mapped = viewportToDocument(rawX, rawY, { viewport: resolveViewport(), event: rawEvent });
    } catch {
      stats.errors += 1;
      return null;
    }
    if (mapped === null || mapped === undefined) return null;
    let mx;
    let my;
    if (Array.isArray(mapped)) {
      mx = mapped[0];
      my = mapped[1];
    } else if (typeof mapped === 'object') {
      mx = mapped.x;
      my = mapped.y;
    } else {
      return null;
    }
    if (typeof mx !== 'number' || !Number.isFinite(mx) || typeof my !== 'number' || !Number.isFinite(my)) {
      return null;
    }
    return { x: mx, y: my };
  }

  function rootElement() {
    return doc.documentElement || doc.body || doc;
  }

  function keyboardFallback() {
    return doc.body || doc.documentElement || doc;
  }

  function connectedToDoc(node) {
    if (!node || typeof node !== 'object') return false;
    let cur = node;
    let guard = 0;
    while (cur && guard < 100000) {
      if (cur === doc) return true;
      cur = cur.parentNode;
      guard += 1;
    }
    return false;
  }

  // ---- 命中测试 ----
  function performHitTest(x, y) {
    stats.hitTests += 1;
    const res = hitTestDocument({
      doc, x, y, getLayoutOf: layoutOf, styleOf, boxExtrasOf, sideTables: resolveSideTables(),
    });
    if (res) {
      stats.hits += 1;
      state.lastHit = { target: res.target, path: res.path.slice(), x, y };
      return res;
    }
    stats.misses += 1;
    state.lastHit = null;
    return null;
  }

  function resolveHit(norm) {
    const coords = mapCoordinates(norm.x, norm.y, norm.raw);
    if (!coords) {
      stats.hitTests += 1;
      stats.misses += 1;
      state.lastHit = null;
      return { hit: null, x: norm.x, y: norm.y, outside: true };
    }
    return { hit: performHitTest(coords.x, coords.y), x: coords.x, y: coords.y, outside: false };
  }

  // ---- 伪类同步 ----
  function setPseudo(node, name, active) {
    if (!node || typeof node !== 'object') return false;
    if (typeof doc.setPseudoState === 'function') {
      try {
        doc.setPseudoState(node, name, active);
        return true;
      } catch {
        stats.errors += 1;
      }
    }
    if (typeof node.setPseudoState === 'function') {
      try {
        node.setPseudoState(name, active);
        return true;
      } catch {
        stats.errors += 1;
      }
    }
    return false;
  }

  function applyPseudoDiff(prevSet, nextSet, name) {
    for (const node of prevSet) {
      if (!nextSet.has(node)) setPseudo(node, name, false);
    }
    for (const node of nextSet) {
      if (!prevSet.has(node)) setPseudo(node, name, true);
    }
  }

  function setHoverChain(chain) {
    const nextArr = [];
    const nextSet = new Set();
    for (const node of chain || []) {
      if (node && node.nodeType === 1 && !nextSet.has(node)) {
        nextSet.add(node);
        nextArr.push(node);
      }
    }
    applyPseudoDiff(hoverSet, nextSet, 'hover');
    hoverSet = nextSet;
    hoverChain = nextArr;
  }

  function latestTouchHoverTarget() {
    for (let i = touchHoverOrder.length - 1; i >= 0; i -= 1) {
      const press = state.presses.get(`p:${touchHoverOrder[i]}`);
      if (press && press.pointerType === 'touch' && press.hoverTarget) return press.hoverTarget;
    }
    return null;
  }

  function applyEffectiveHover() {
    const touchTarget = latestTouchHoverTarget();
    if (touchTarget) {
      setHoverChain(elementChainOf(touchTarget));
      return;
    }
    setHoverChain(mouseHoverChain);
  }

  function markTouchHover(pointerId) {
    const idx = touchHoverOrder.indexOf(pointerId);
    if (idx >= 0) touchHoverOrder.splice(idx, 1);
    touchHoverOrder.push(pointerId);
  }

  function dropTouchHover(pointerId) {
    const idx = touchHoverOrder.indexOf(pointerId);
    if (idx >= 0) touchHoverOrder.splice(idx, 1);
  }

  function hoverTargetFor(captureTarget, hit) {
    if (captureTarget) return captureTarget;
    return hit ? hit.target : null;
  }

  function recomputeActiveChain() {
    const nextArr = [];
    const nextSet = new Set();
    for (const press of state.presses.values()) {
      for (const node of elementChainOf(press.downTarget)) {
        if (!nextSet.has(node)) {
          nextSet.add(node);
          nextArr.push(node);
        }
      }
    }
    applyPseudoDiff(activeSet, nextSet, 'active');
    activeSet = nextSet;
    activeChain = nextArr;
  }

  function hasFocusPseudo(node) {
    return !!(node && node._pseudo && typeof node._pseudo.has === 'function' && node._pseudo.has('focus'));
  }

  function setFocusPseudo(node, active) {
    if (!node || typeof node !== 'object') return;
    if (active) {
      if (!hasFocusPseudo(node)) setPseudo(node, 'focus', true);
      bridgeFocusNodes.add(node);
      syncFocusObserver();
      return;
    }
    // 无条件通知：即使 node._pseudo 未含 focus（外部 node.focus() 只改 activeElement），
    // 失去 :focus 仍必须入队 PSEUDO_CLASS 脏位让依赖 :focus 的样式失效。
    setPseudo(node, 'focus', false);
    bridgeFocusNodes.delete(node);
    syncFocusObserver();
  }

  function reconcileFocusPseudo() {
    const active = activeElementNode();
    for (const node of [...bridgeFocusNodes]) {
      if (node !== active) {
        setPseudo(node, 'focus', false);
        bridgeFocusNodes.delete(node);
      }
    }
    syncFocusObserver();
  }

  function syncFocusObserver() {
    const shouldAttach = !state.disposed
      && bridgeFocusNodes.size > 0
      && typeof doc.addEventListener === 'function';
    if (shouldAttach === focusObserverAttached) return;
    if (shouldAttach) {
      try {
        doc.addEventListener('blur', reconcileFocusPseudo, true);
        doc.addEventListener('focus', reconcileFocusPseudo, true);
        focusObserverAttached = true;
      } catch {
        stats.errors += 1;
      }
      return;
    }
    try {
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('blur', reconcileFocusPseudo, true);
        doc.removeEventListener('focus', reconcileFocusPseudo, true);
      }
    } catch {
      stats.errors += 1;
    }
    focusObserverAttached = false;
  }

  // ---- 事件构造与派发 ----
  function buildEvent(type, init = {}) {
    const bubbles = init.bubbles !== false;
    const cancelable = init.cancelable !== false;
    const eventOptions = {
      bubbles,
      cancelable,
      detail: init.detail !== undefined ? init.detail : 0,
      timeStamp: init.timeStamp !== undefined ? init.timeStamp : now(),
      button: init.button !== undefined ? init.button : 0,
      buttons: init.buttons !== undefined ? init.buttons : 0,
      ctrlKey: !!init.ctrlKey,
      shiftKey: !!init.shiftKey,
      altKey: !!init.altKey,
    };
    if (init.x !== undefined && init.y !== undefined) {
      eventOptions.x = init.x;
      eventOptions.y = init.y;
      eventOptions.clientX = init.x;
      eventOptions.clientY = init.y;
    }
    if (init.key !== undefined) eventOptions.key = init.key;
    if (init.code !== undefined) eventOptions.code = init.code;
    if (init.deltaY !== undefined) eventOptions.deltaY = init.deltaY;
    if (init.pointerId !== undefined) eventOptions.pointerId = init.pointerId;
    const ev = new VEvent(type, eventOptions);
    ev.metaKey = !!init.metaKey;
    ev.repeat = !!init.repeat;
    if (init.pointerType !== undefined) ev.pointerType = init.pointerType;
    if (init.isPrimary !== undefined) ev.isPrimary = !!init.isPrimary;
    if (init.deltaX !== undefined) ev.deltaX = init.deltaX;
    if (init.deltaMode !== undefined) ev.deltaMode = init.deltaMode;
    if (init.relatedTarget !== undefined) ev.relatedTarget = init.relatedTarget;
    if (init.fromKeyboard !== undefined) ev.fromKeyboard = !!init.fromKeyboard;
    return ev;
  }

  function dispatchEventSafe(target, ev) {
    if (!target || typeof target.dispatchEvent !== 'function') return !ev.defaultPrevented;
    try {
      target.dispatchEvent(ev);
    } catch {
      stats.errors += 1;
    }
    return ev.defaultPrevented !== true;
  }

  function recordLastEvent(type, fields) {
    const entry = { type };
    if (fields.x !== undefined) entry.x = fields.x;
    if (fields.y !== undefined) entry.y = fields.y;
    if (fields.timeStamp !== undefined) entry.timeStamp = fields.timeStamp;
    if (fields.pointerId !== undefined) entry.pointerId = fields.pointerId;
    if (fields.pointerType !== undefined) entry.pointerType = fields.pointerType;
    if (fields.key !== undefined) entry.key = fields.key;
    if (fields.code !== undefined) entry.code = fields.code;
    state.lastEvent = entry;
  }

  // ---- 指针捕获 ----
  function pointerTypeForCapture(pointerId) {
    const press = state.presses.get(`p:${pointerId}`);
    if (press) return press.pointerType;
    return state.pointerTypes.get(pointerId) || 'mouse';
  }

  function notifyCapture(type, target, pointerId, pointerType, x, y, timeStamp) {
    if (captureNoticeDepth >= 8) return;
    let dispatchTarget = target;
    if (!connectedToDoc(dispatchTarget)) {
      // 与 Pointer Events 规范/WPT 一致：捕获节点已脱离文档时 lostpointercapture 改在文档上派发；
      // gotpointercapture 只能针对已接入文档的节点，脱离时放弃投递。
      if (type !== 'lostpointercapture') return;
      dispatchTarget = doc && typeof doc.dispatchEvent === 'function' ? doc : null;
    }
    if (!dispatchTarget || typeof dispatchTarget.dispatchEvent !== 'function') return;
    const press = state.presses.get(`p:${pointerId}`);
    captureNoticeDepth += 1;
    try {
      const ev = buildEvent(type, {
        bubbles: true,
        cancelable: false,
        x,
        y,
        button: 0,
        buttons: 0,
        pointerId,
        pointerType,
        isPrimary: press ? press.isPrimary : true,
        timeStamp,
      });
      dispatchEventSafe(dispatchTarget, ev);
    } finally {
      captureNoticeDepth -= 1;
    }
  }

  function releaseCaptureInternal(pointerId, releaseOpts = {}) {
    const target = state.captures.get(pointerId);
    if (!target) return false;
    state.captures.delete(pointerId);
    stats.captureReleases += 1;
    // 显式捕获释放 = 本次按压捕获彻底结束：触摸按压剩余部分禁止回退隐式捕获（规范口径；
    // 显式重新 setPointerCapture 会解除抑制，见 setPointerCapture）。
    const press = state.presses.get(`p:${pointerId}`);
    if (press && press.pointerType === 'touch') state.implicitSuppressed.add(pointerId);
    if (releaseOpts.dispatch !== false) {
      const press = state.presses.get(`p:${pointerId}`);
      const pType = press ? press.pointerType : (releaseOpts.pointerType || pointerTypeForCapture(pointerId));
      const x = releaseOpts.x !== undefined ? releaseOpts.x : (press ? press.lastX : 0);
      const y = releaseOpts.y !== undefined ? releaseOpts.y : (press ? press.lastY : 0);
      const timeStamp = releaseOpts.timeStamp !== undefined ? releaseOpts.timeStamp : now();
      notifyCapture('lostpointercapture', target, pointerId, pType, x, y, timeStamp);
    }
    return true;
  }

  function activeCaptureTarget(pointerId, releaseOpts) {
    if (!state.captures.has(pointerId)) return null;
    const target = state.captures.get(pointerId);
    if (!connectedToDoc(target)) {
      releaseCaptureInternal(pointerId, { dispatch: true, ...(releaseOpts || {}) });
      return null;
    }
    return target;
  }

  // 触摸隐式捕获目标：仅当显式捕获未生效、按压为 touch 且该次按压未被显式释放抑制时返回按下目标；
  // 下按目标脱离文档时与显式捕获同口径惰性失效（不派发 lostpointercapture）。
  function implicitCaptureTarget(pointerId) {
    if (state.captures.has(pointerId)) return null;
    if (state.implicitSuppressed.has(pointerId)) return null;
    const press = state.presses.get(`p:${pointerId}`);
    if (!press || press.pointerType !== 'touch') return null;
    if (!press.downTarget || !connectedToDoc(press.downTarget)) return null;
    return press.downTarget;
  }

  function effectiveCaptureTarget(pointerId, releaseOpts) {
    const explicit = activeCaptureTarget(pointerId, releaseOpts);
    if (explicit) return explicit;
    return implicitCaptureTarget(pointerId);
  }

  function setPointerCapture(pointerIdRaw, node) {
    if (state.disposed) return false;
    const pointerId = finiteOrNull(pointerIdRaw);
    if (pointerId === null) return false;
    if (!node || typeof node !== 'object' || node.nodeType !== 1) return false;
    if (!connectedToDoc(node)) return false;
    const prev = state.captures.get(pointerId);
    if (prev === node) return true;
    if (prev) releaseCaptureInternal(pointerId, { dispatch: true });
    // 本次显式建立解除隐式抑制（裸命中窗口内重新捕获仍生效）。
    state.implicitSuppressed.delete(pointerId);
    state.pointerTypes.set(pointerId, pointerTypeForCapture(pointerId));
    state.captures.set(pointerId, node);
    stats.captureSets += 1;
    const press = state.presses.get(`p:${pointerId}`);
    notifyCapture(
      'gotpointercapture',
      node,
      pointerId,
      pointerTypeForCapture(pointerId),
      press ? press.lastX : 0,
      press ? press.lastY : 0,
      now(),
    );
    return true;
  }

  function releasePointerCapture(pointerIdRaw, node) {
    if (state.disposed) return false;
    const pointerId = finiteOrNull(pointerIdRaw);
    if (pointerId === null) return false;
    if (!state.captures.has(pointerId)) {
      // 仅隐式捕获在册时释放同样生效：结束该次按压的隐式捕获（不派发 lostpointercapture，
      // 与隐式捕获建立时静默一致），后续 move/up 走裸命中。
      const implicit = implicitCaptureTarget(pointerId);
      if (!implicit) return false;
      if (node !== undefined && node !== null && implicit !== node) return false;
      state.implicitSuppressed.add(pointerId);
      return true;
    }
    if (node !== undefined && node !== null && state.captures.get(pointerId) !== node) return false;
    return releaseCaptureInternal(pointerId, { dispatch: true });
  }

  function hasPointerCapture(pointerIdRaw, node) {
    const pointerId = finiteOrNull(pointerIdRaw);
    if (pointerId === null) return false;
    if (state.captures.has(pointerId)) {
      if (node === undefined) return true;
      return state.captures.get(pointerId) === node;
    }
    // 触摸隐式捕获同样使 hasPointerCapture 为真（Pointer Events 规范）。
    const implicit = implicitCaptureTarget(pointerId);
    if (!implicit) return false;
    if (node === undefined) return true;
    return implicit === node;
  }

  function installCaptureApi(node) {
    if (!node || typeof node !== 'object' || node.nodeType !== 1) return;
    if (state.captureApi.has(node)) return;
    if (
      typeof node.setPointerCapture === 'function'
      && typeof node.releasePointerCapture === 'function'
      && typeof node.hasPointerCapture === 'function'
    ) return;
    const methods = [
      ['setPointerCapture', function capture(pointerId) { return setPointerCapture(pointerId, node); }],
      ['releasePointerCapture', function releaseCapture(pointerId) { return releasePointerCapture(pointerId, node); }],
      ['hasPointerCapture', function hasCapture(pointerId) { return hasPointerCapture(pointerId, node); }],
    ];
    const saved = new Map();
    for (const [name] of methods) {
      saved.set(name, Object.getOwnPropertyDescriptor(node, name) || null);
    }
    const installed = new Map();
    try {
      for (const [name, fn] of methods) {
        defineHiddenMethod(node, name, fn);
        installed.set(name, fn);
      }
    } catch {
      for (const [name, fn] of installed) {
        if (node[name] !== fn) continue;
        try {
          const original = saved.get(name);
          if (original) Object.defineProperty(node, name, original);
          else delete node[name];
        } catch { /* 回滚尽力而为 */ }
      }
      return;
    }
    state.captureApi.set(node, { saved, installed });
  }

  function restoreCaptureApi(node, entry) {
    if (!entry || !(entry.saved instanceof Map)) return;
    for (const [name, original] of entry.saved) {
      try {
        const installed = entry.installed ? entry.installed.get(name) : null;
        const current = Object.getOwnPropertyDescriptor(node, name);
        if (!installed || !current || current.value !== installed) continue;
        if (original) Object.defineProperty(node, name, original);
        else delete node[name];
      } catch { /* 清理异常不阻塞 dispose */ }
    }
  }

  function ensureCaptureApiOnPath(target) {
    let cur = target;
    let guard = 0;
    while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
      installCaptureApi(cur);
      cur = cur.parentNode;
      guard += 1;
    }
  }

  // ---- 焦点 ----
  function activeElementNode() {
    const active = doc.activeElement;
    return active && typeof active === 'object' && active.nodeType === 1 ? active : null;
  }

  function dispatchFocusPair(bubbleType, target, relatedTarget) {
    if (syntheticFocusPairDepth >= 8) return;
    syntheticFocusPairDepth += 1;
    try {
      dispatchEventSafe(target, buildEvent(bubbleType, {
        bubbles: true,
        cancelable: false,
        detail: 0,
        relatedTarget: relatedTarget || null,
        timeStamp: now(),
      }));
    } finally {
      syntheticFocusPairDepth -= 1;
    }
  }

  function dispatchFocusEvent(type, target, relatedTarget) {
    syntheticFocusPairDepth += 1;
    try {
      dispatchEventSafe(target, buildEvent(type, {
        bubbles: false,
        cancelable: false,
        detail: 0,
        relatedTarget: relatedTarget || null,
        timeStamp: now(),
      }));
    } finally {
      syntheticFocusPairDepth -= 1;
    }
    // 冒泡对应事件（附加式，与规范顺序一致）：focusout 紧随 blur、focusin 紧随 focus。
    // 仅在焦点仍归属目标时派发，避免处理器内重入改焦后发出过期通知；
    // focusout/focusin 处理器 preventDefault 不影响既成焦点状态（cancelable=false）。
    if (type === 'blur' && activeElementNode() !== target) {
      dispatchFocusPair('focusout', target, relatedTarget);
    } else if (type === 'focus' && activeElementNode() === target) {
      dispatchFocusPair('focusin', target, relatedTarget);
    }
  }

  function focusElement(el, relatedTarget = null) {
    if (!el || el.nodeType !== 1) return false;
    if (!connectedToDoc(el)) return false;
    if (!isFocusableElement(el, { isExcluded: isStyleExcluded })) return false;
    reconcileFocusPseudo();
    const prev = activeElementNode();
    if (prev === el) return false;
    let prevFocused = null;
    if (prev && prev !== doc.body) {
      prevFocused = prev;
      setFocusPseudo(prev, false);
      if (doc.activeElement === prev) doc.activeElement = doc.body || doc.documentElement || null;
      dispatchFocusEvent('blur', prev, el);
      stats.blurChanges += 1;
    }
    doc.activeElement = el;
    setFocusPseudo(el, true);
    dispatchFocusEvent('focus', el, relatedTarget || prevFocused);
    stats.focusChanges += 1;
    return true;
  }

  function blurActiveElement(relatedTarget = null) {
    reconcileFocusPseudo();
    const prev = activeElementNode();
    if (!prev || prev === doc.body) return false;
    setFocusPseudo(prev, false);
    if (doc.activeElement === prev) doc.activeElement = doc.body || doc.documentElement || null;
    dispatchFocusEvent('blur', prev, relatedTarget);
    stats.blurChanges += 1;
    return true;
  }

  function focusOrBlurFromTarget(target) {
    const focusable = nearestFocusable(target, { isExcluded: isStyleExcluded });
    if (focusable) return focusElement(focusable);
    return blurActiveElement();
  }

  // ---- 输入归一化 ----
  function readNormalized(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const type = typeof raw.type === 'string' && raw.type.length > 0 ? raw.type : null;
    if (!type) return null;
    let x = finiteOrNull(raw.x);
    if (x === null) x = finiteOrNull(raw.clientX);
    if (x === null) x = 0;
    let y = finiteOrNull(raw.y);
    if (y === null) y = finiteOrNull(raw.clientY);
    if (y === null) y = 0;
    const button = finiteOrNull(raw.button);
    const buttons = finiteOrNull(raw.buttons);
    let pointerIdRaw = finiteOrNull(raw.pointerId);
    if (pointerIdRaw === null) pointerIdRaw = finiteOrNull(raw.identifier);
    const pointerTypeRaw = typeof raw.pointerType === 'string' && raw.pointerType.trim().length > 0
      ? raw.pointerType.trim().toLowerCase()
      : null;
    return {
      raw,
      type,
      x,
      y,
      button: button === null ? 0 : button,
      buttonProvided: button !== null,
      buttons,
      pointerIdRaw,
      pointerTypeRaw,
      deltaX: finiteOrNull(raw.deltaX) ?? 0,
      deltaY: finiteOrNull(raw.deltaY) ?? 0,
      deltaMode: finiteOrNull(raw.deltaMode) ?? 0,
      key: typeof raw.key === 'string' ? raw.key : '',
      code: typeof raw.code === 'string' ? raw.code : '',
      ctrlKey: !!raw.ctrlKey,
      shiftKey: !!raw.shiftKey,
      altKey: !!raw.altKey,
      metaKey: !!raw.metaKey,
      repeat: !!raw.repeat,
      isPrimaryRaw: typeof raw.isPrimary === 'boolean' ? raw.isPrimary : null,
      timeStamp: finiteOrNull(raw.timeStamp) ?? now(),
    };
  }

  function pointerIdentity(norm, defaultType) {
    const pointerType = norm.pointerTypeRaw || defaultType;
    let pointerId;
    if (norm.pointerIdRaw !== null) pointerId = norm.pointerIdRaw;
    else pointerId = pointerType === 'touch' ? 0 : 1;
    return { pointerId, pointerType };
  }

  function mouseButtonsMask() {
    let mask = 0;
    for (const press of state.presses.values()) {
      if (press.channel === 'mouse') mask |= (press.buttons | 0);
    }
    return mask;
  }

  // ---- 兼容鼠标事件（指针通道合成） ----
  function dupMouseKey(type, timeStamp, x, y, button) {
    return `${type}|${timeStamp}|${x}|${y}|${button}`;
  }

  function consumeDuplicateMouse(type, norm, button) {
    const key = dupMouseKey(type, norm.timeStamp, norm.x, norm.y, button);
    if (!state.duplicateMouse.has(key)) return false;
    state.duplicateMouse.delete(key);
    stats.suppressedDuplicates += 1;
    return true;
  }

  function rememberCompatMouse(type, norm, button) {
    const key = dupMouseKey(type, norm.timeStamp, norm.x, norm.y, button);
    if (state.duplicateMouse.size >= 64) {
      const oldest = state.duplicateMouse.keys().next().value;
      if (oldest !== undefined) state.duplicateMouse.delete(oldest);
    }
    state.duplicateMouse.set(key, true);
  }

  function dispatchCompatMouse(type, target, info) {
    const { x, y, button, buttons, norm } = info;
    if (!isMouseCompatiblePointer(info.pointerType, compatEnabled)) return null;
    const ev = buildEvent(type, {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    rememberCompatMouse(type, norm, button);
    stats.compatMouse += 1;
    return ev;
  }

  // ---- click 合成 ----
  function nextClickDetail(target, x, y, timeStamp) {
    const prev = state.lastClick;
    let detail = 1;
    if (
      prev
      && prev.target === target
      && timeStamp - prev.timeStamp >= 0
      && timeStamp - prev.timeStamp <= clickIntervalMs
      && distanceBetween(prev.x, prev.y, x, y) <= clickThresholdPx
    ) {
      detail = prev.detail + 1;
    }
    state.lastClick = { target, x, y, timeStamp, detail };
    return detail;
  }

  function synthesizeClick(plan) {
    const { target, x, y, pointerId, pointerType, timeStamp, norm } = plan;
    const detail = nextClickDetail(target, x, y, timeStamp);
    const ev = buildEvent('click', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: 0,
      buttons: 0,
      detail,
      pointerId,
      pointerType,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp,
    });
    dispatchEventSafe(target, ev);
    stats.clicks += 1;
    return !ev.defaultPrevented;
  }

  // ---- 指针通道 ----
  function handlePointerDown(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    state.pointerTypes.set(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    if (state.presses.has(key)) state.presses.delete(key);
    state.implicitSuppressed.delete(pointerId);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true, x, y, pointerType, timeStamp: norm.timeStamp,
      });
    }
    const button = pointerType === 'touch' ? 0 : norm.button;
    const buttons = norm.buttons !== null ? norm.buttons : defaultButtonsFor('pointerdown', button);
    let anySameType = false;
    for (const press of state.presses.values()) {
      if (press.pointerType === pointerType) { anySameType = true; break; }
    }
    const isPrimary = norm.isPrimaryRaw !== null ? norm.isPrimaryRaw : !anySameType;
    const press = {
      key,
      channel: 'pointer',
      pointerId,
      pointerType,
      isPrimary,
      downTarget: target,
      downX: x,
      downY: y,
      lastX: x,
      lastY: y,
      hoverTarget: hit ? hit.target : null,
      button,
      buttons,
      timeStamp: norm.timeStamp,
      moved: false,
      defaultPrevented: false,
      compatSuppressed: false,
    };
    state.presses.set(key, press);
    if (pointerType === 'touch') {
      markTouchHover(pointerId);
    } else {
      mouseHoverChain = hit ? elementChainOf(hit.target) : [];
    }
    applyEffectiveHover();
    recomputeActiveChain();
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      pointerId,
      pointerType,
      isPrimary,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    press.defaultPrevented = ev.defaultPrevented === true;
    press.compatSuppressed = press.defaultPrevented;
    if (isMouseCompatiblePointer(pointerType, compatEnabled) && !press.compatSuppressed) {
      dispatchCompatMouse('mousedown', target, { x, y, button, buttons, norm, pointerType });
    }
    if (!ev.defaultPrevented && button === 2 && pointerType !== 'touch') {
      dispatchContextMenu(target, { x, y, buttons, norm, pointerId, pointerType });
    }
    if (!ev.defaultPrevented && button === 0) {
      focusOrBlurFromTarget(target);
    }
    if (pointerType === 'touch') stats.implicitCaptures += 1;
    stats.pointerdown += 1;
    recordLastEvent('pointerdown', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  function handlePointerMove(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    state.pointerTypes.set(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const captureTarget = effectiveCaptureTarget(pointerId, {
      x, y, pointerType, timeStamp: norm.timeStamp,
    });
    const target = captureTarget || (hit ? hit.target : rootElement());
    const hoverTarget = hoverTargetFor(captureTarget, hit);
    if (pointerType === 'touch') {
      if (press) {
        press.hoverTarget = hoverTarget;
        markTouchHover(pointerId);
        applyEffectiveHover();
      }
    } else {
      mouseHoverChain = hoverTarget ? elementChainOf(hoverTarget) : [];
      applyEffectiveHover();
    }
    let buttons = norm.buttons;
    if (buttons === null) buttons = press ? press.buttons : 0;
    if (press) {
      press.lastX = x;
      press.lastY = y;
      press.buttons = buttons;
      if (!press.moved && distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx) {
        press.moved = true;
      }
    }
    const isPrimary = press
      ? press.isPrimary
      : (norm.isPrimaryRaw !== null ? norm.isPrimaryRaw : pointerType === 'mouse');
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointermove', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: norm.button,
      buttons,
      pointerId,
      pointerType,
      isPrimary,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    if (isMouseCompatiblePointer(pointerType, compatEnabled) && !(press && press.compatSuppressed)) {
      dispatchCompatMouse('mousemove', target, { x, y, button: norm.button, buttons, norm, pointerType });
    }
    stats.pointermove += 1;
    recordLastEvent('pointermove', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  function handlePointerUp(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    state.pointerTypes.set(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const captureTarget = effectiveCaptureTarget(pointerId, {
      x, y, pointerType, timeStamp: norm.timeStamp,
    });
    const target = captureTarget || (hit ? hit.target : rootElement());
    const button = press ? press.button : (pointerType === 'touch' ? 0 : norm.button);
    const buttons = norm.buttons !== null ? norm.buttons : 0;
    const isPrimary = press
      ? press.isPrimary
      : (norm.isPrimaryRaw !== null ? norm.isPrimaryRaw : pointerType === 'mouse');
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointerup', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      pointerId,
      pointerType,
      isPrimary,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true,
        x,
        y,
        pointerType,
        timeStamp: norm.timeStamp,
      });
    }
    let clickPlan = null;
    if (press) {
      const movedTooFar = press.moved || distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx;
      let clickTarget = null;
      if (captureTarget) clickTarget = captureTarget;
      else if (press.downTarget === target) clickTarget = target;
      if (
        press.button === 0
        && !movedTooFar
        && clickTarget
        && !press.defaultPrevented
        && !ev.defaultPrevented
      ) {
        clickPlan = {
          target: clickTarget, x, y, pointerId, pointerType, timeStamp: norm.timeStamp, norm,
        };
      }
    }
    state.presses.delete(key);
    state.implicitSuppressed.delete(pointerId);
    if (pointerType === 'touch') {
      dropTouchHover(pointerId);
      applyEffectiveHover();
    } else {
      mouseHoverChain = hit ? elementChainOf(hit.target) : [];
      applyEffectiveHover();
    }
    recomputeActiveChain();
    if (isMouseCompatiblePointer(pointerType, compatEnabled) && press && !press.compatSuppressed) {
      dispatchCompatMouse('mouseup', target, { x, y, button, buttons, norm, pointerType });
    }
    if (clickPlan) synthesizeClick(clickPlan);
    stats.pointerup += 1;
    recordLastEvent('pointerup', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  function handlePointerCancel(norm) {
    const { pointerId, pointerType } = pointerIdentity(norm, 'mouse');
    state.pointerTypes.set(pointerId, pointerType);
    const key = `p:${pointerId}`;
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const captureTarget = effectiveCaptureTarget(pointerId, {
      x, y, pointerType, timeStamp: norm.timeStamp,
    });
    let target = captureTarget;
    if (!target && press && connectedToDoc(press.downTarget)) target = press.downTarget;
    if (!target) target = hit ? hit.target : rootElement();
    ensureCaptureApiOnPath(target);
    const ev = buildEvent('pointercancel', {
      bubbles: true,
      cancelable: false,
      x,
      y,
      button: press ? press.button : norm.button,
      buttons: 0,
      pointerId,
      pointerType,
      isPrimary: press ? press.isPrimary : true,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    if (state.captures.has(pointerId)) {
      releaseCaptureInternal(pointerId, {
        dispatch: true,
        x,
        y,
        pointerType,
        timeStamp: norm.timeStamp,
      });
    }
    state.presses.delete(key);
    state.implicitSuppressed.delete(pointerId);
    if (pointerType === 'touch') {
      dropTouchHover(pointerId);
      applyEffectiveHover();
    } else {
      mouseHoverChain = hit ? elementChainOf(hit.target) : [];
      applyEffectiveHover();
    }
    recomputeActiveChain();
    stats.pointercancel += 1;
    recordLastEvent('pointercancel', { x, y, timeStamp: norm.timeStamp, pointerId, pointerType });
    return !ev.defaultPrevented;
  }

  // ---- 显式鼠标通道 ----
  function mouseDownPressKey(button) {
    return `m:${button}`;
  }

  function handleMouseDown(norm) {
    const button = norm.button;
    if (consumeDuplicateMouse('mousedown', norm, button)) return false;
    const key = mouseDownPressKey(button);
    if (state.presses.has(key)) state.presses.delete(key);
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    const buttons = norm.buttons !== null ? norm.buttons : defaultButtonsFor('mousedown', button);
    const press = {
      key,
      channel: 'mouse',
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      downTarget: target,
      downX: x,
      downY: y,
      lastX: x,
      lastY: y,
      button,
      buttons,
      timeStamp: norm.timeStamp,
      moved: false,
      defaultPrevented: false,
      compatSuppressed: false,
    };
    state.presses.set(key, press);
    mouseHoverChain = hit ? elementChainOf(hit.target) : [];
    applyEffectiveHover();
    recomputeActiveChain();
    const ev = buildEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    press.defaultPrevented = ev.defaultPrevented === true;
    if (!ev.defaultPrevented && button === 2) {
      dispatchContextMenu(target, { x, y, buttons, norm });
    }
    if (!ev.defaultPrevented && button === 0) focusOrBlurFromTarget(target);
    stats.mousedown += 1;
    recordLastEvent('mousedown', { x, y, timeStamp: norm.timeStamp, pointerId: press.pointerId, pointerType: 'mouse' });
    return !ev.defaultPrevented;
  }

  function handleMouseMove(norm) {
    const button = norm.button;
    if (consumeDuplicateMouse('mousemove', norm, button)) return false;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    mouseHoverChain = hit ? elementChainOf(hit.target) : [];
    applyEffectiveHover();
    const buttons = norm.buttons !== null ? norm.buttons : mouseButtonsMask();
    for (const press of state.presses.values()) {
      if (press.channel !== 'mouse') continue;
      press.lastX = x;
      press.lastY = y;
      press.buttons = buttons;
      if (!press.moved && distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx) {
        press.moved = true;
      }
    }
    const ev = buildEvent('mousemove', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    stats.mousemove += 1;
    recordLastEvent('mousemove', { x, y, timeStamp: norm.timeStamp, pointerId: 1, pointerType: 'mouse' });
    return !ev.defaultPrevented;
  }

  function handleMouseUp(norm) {
    const button = norm.button;
    if (consumeDuplicateMouse('mouseup', norm, button)) return false;
    const key = mouseDownPressKey(button);
    const press = state.presses.get(key) || null;
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    const buttons = norm.buttons !== null ? norm.buttons : 0;
    const ev = buildEvent('mouseup', {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    });
    dispatchEventSafe(target, ev);
    let clickPlan = null;
    if (press) {
      const movedTooFar = press.moved || distanceBetween(press.downX, press.downY, x, y) > clickThresholdPx;
      if (
        press.button === 0
        && !movedTooFar
        && press.downTarget === target
        && !press.defaultPrevented
        && !ev.defaultPrevented
      ) {
        clickPlan = {
          target, x, y, pointerId: 1, pointerType: 'mouse', timeStamp: norm.timeStamp, norm,
        };
      }
    }
    state.presses.delete(key);
    recomputeActiveChain();
    if (clickPlan) synthesizeClick(clickPlan);
    stats.mouseup += 1;
    recordLastEvent('mouseup', { x, y, timeStamp: norm.timeStamp, pointerId: 1, pointerType: 'mouse' });
    return !ev.defaultPrevented;
  }

  // ---- 触摸 → 指针 ----
  function readChangedTouches(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const list = raw.changedTouches;
    if (!list || typeof list.length !== 'number' || list.length === 0) return null;
    const cap = Math.min(list.length, 16);
    const out = [];
    for (let i = 0; i < cap; i += 1) {
      let item;
      try {
        item = list[i];
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const id = finiteOrNull(item.identifier);
      const cx = finiteOrNull(item.clientX) ?? finiteOrNull(item.x);
      const cy = finiteOrNull(item.clientY) ?? finiteOrNull(item.y);
      if (id === null && cx === null && cy === null) continue;
      out.push({ identifier: id, x: cx, y: cy });
    }
    return out.length ? out : null;
  }

  function dispatchMappedTouch(mappedType, touchNorm) {
    if (mappedType === 'pointerdown') return handlePointerDown(touchNorm);
    if (mappedType === 'pointermove') return handlePointerMove(touchNorm);
    if (mappedType === 'pointerup') return handlePointerUp(touchNorm);
    return handlePointerCancel(touchNorm);
  }

  function handleTouch(norm) {
    const origType = norm.type;
    if (origType === 'touchstart') stats.touchstart += 1;
    else if (origType === 'touchmove') stats.touchmove += 1;
    else if (origType === 'touchend') stats.touchend += 1;
    else stats.touchcancel += 1;
    const mappedType = TOUCH_TO_POINTER_MAP[origType] || 'pointercancel';
    let buttons;
    if (mappedType === 'pointerdown') buttons = norm.buttons !== null ? norm.buttons : 1;
    else if (mappedType === 'pointerup' || mappedType === 'pointercancel') buttons = 0;
    else buttons = norm.buttons !== null ? norm.buttons : 0;

    const changed = readChangedTouches(norm.raw);
    // ≥1 即展开：单触点批次是单指 touchend 的常态形态，其条目 identifier/坐标应优先于
    // 可能被宿主归一化填错的顶层字段（批次分支逐条目自带 identifier/x/y）。
    if (changed && changed.length >= 1) {
      let result = true;
      for (const touch of changed) {
        const mapped = {
          ...norm,
          type: mappedType,
          x: touch.x !== null ? touch.x : norm.x,
          y: touch.y !== null ? touch.y : norm.y,
          pointerIdRaw: touch.identifier !== null ? touch.identifier : norm.pointerIdRaw,
          pointerTypeRaw: 'touch',
          button: 0,
          buttons,
        };
        const sub = dispatchMappedTouch(mappedType, mapped);
        if (sub !== true) result = false;
      }
      return result;
    }

    let touchId = norm.pointerIdRaw;
    if (touchId === null) {
      const ident = norm.raw && typeof norm.raw.identifier === 'number' && Number.isFinite(norm.raw.identifier)
        ? norm.raw.identifier
        : null;
      touchId = ident !== null ? ident : 0;
    }
    const mapped = {
      ...norm,
      type: mappedType,
      pointerIdRaw: touchId,
      pointerTypeRaw: 'touch',
      button: 0,
      buttons,
    };
    return dispatchMappedTouch(mappedType, mapped);
  }

  // ---- 滚轮 ----
  function handleWheel(norm) {
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    const init = {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: norm.button,
      buttons: norm.buttons !== null ? norm.buttons : 0,
      deltaX: norm.deltaX,
      deltaY: norm.deltaY,
      deltaMode: norm.deltaMode,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    };
    if (norm.pointerIdRaw !== null) init.pointerId = norm.pointerIdRaw;
    const ev = buildEvent('wheel', init);
    dispatchEventSafe(target, ev);
    stats.wheel += 1;
    recordLastEvent('wheel', { x, y, timeStamp: norm.timeStamp });
    return !ev.defaultPrevented;
  }

  function dispatchContextMenu(target, info) {
    const { norm } = info;
    const init = {
      bubbles: true,
      cancelable: true,
      x: info.x,
      y: info.y,
      button: 2,
      buttons: info.buttons !== null && info.buttons !== undefined ? info.buttons : 2,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    };
    if (info.pointerId !== undefined) init.pointerId = info.pointerId;
    if (info.pointerType !== undefined) init.pointerType = info.pointerType;
    const ev = buildEvent('contextmenu', init);
    dispatchEventSafe(target, ev);
    stats.contextmenu += 1;
    return ev;
  }

  function handleContextMenu(norm) {
    const resolved = resolveHit(norm);
    const hit = resolved.hit;
    const x = resolved.x;
    const y = resolved.y;
    const target = hit ? hit.target : rootElement();
    const buttons = norm.buttons !== null ? norm.buttons : 2;
    const init = {
      bubbles: true,
      cancelable: true,
      x,
      y,
      button: 2,
      buttons,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      detail: 0,
    };
    if (norm.pointerIdRaw !== null) init.pointerId = norm.pointerIdRaw;
    if (norm.pointerTypeRaw) init.pointerType = norm.pointerTypeRaw;
    const ev = buildEvent('contextmenu', init);
    dispatchEventSafe(target, ev);
    stats.contextmenu += 1;
    recordLastEvent('contextmenu', { x, y, timeStamp: norm.timeStamp });
    return !ev.defaultPrevented;
  }

  // ---- 键盘 ----
  function isActivationKey(key, code) {
    return key === 'Enter' || key === ' ' || key === 'Spacebar' || code === 'Space' || code === 'NumpadEnter';
  }

  function isStyleDisplayNone(node) {
    return styleInfoOf(node).displayNone;
  }

  function moveFocusByTab(direction) {
    const current = activeElementNode();
    const next = nextTabTarget(doc, current, direction, {
      isHidden: isStyleDisplayNone,
      isExcluded: isStyleExcluded,
    });
    if (!next) return false;
    return focusElement(next, current);
  }

  function dispatchKeyboardClick(el, norm) {
    const ev = buildEvent('click', {
      bubbles: true,
      cancelable: true,
      x: 0,
      y: 0,
      button: 0,
      buttons: 0,
      detail: 0,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      timeStamp: norm.timeStamp,
      fromKeyboard: true,
    });
    dispatchEventSafe(el, ev);
    stats.keyboardClicks += 1;
    return !ev.defaultPrevented;
  }

  function handleKey(norm, phase) {
    const active = activeElementNode();
    const activeFocusable = !!(active
      && active !== doc.body
      && connectedToDoc(active)
      && isFocusableElement(active, { isExcluded: isStyleExcluded }));
    const target = activeFocusable ? active : keyboardFallback();
    const ev = buildEvent(phase, {
      bubbles: true,
      cancelable: true,
      key: norm.key,
      code: norm.code,
      ctrlKey: norm.ctrlKey,
      shiftKey: norm.shiftKey,
      altKey: norm.altKey,
      metaKey: norm.metaKey,
      repeat: norm.repeat,
      timeStamp: norm.timeStamp,
      detail: 0,
      button: 0,
      buttons: 0,
    });
    dispatchEventSafe(target, ev);
    if (phase === 'keydown' && !ev.defaultPrevented) {
      if (norm.key === 'Tab') {
        if (moveFocusByTab(norm.shiftKey ? -1 : 1)) stats.tabMoves += 1;
      } else if (isActivationKey(norm.key, norm.code) && !norm.repeat) {
        if (activeFocusable && isActivatableElement(active)) {
          dispatchKeyboardClick(active, norm);
        }
      }
    }
    stats[phase] += 1;
    recordLastEvent(phase, { timeStamp: norm.timeStamp, key: norm.key, code: norm.code });
    return !ev.defaultPrevented;
  }

  // ---- 生命周期 ----
  function clearTransient() {
    for (const pointerId of [...state.captures.keys()]) {
      releaseCaptureInternal(pointerId, { dispatch: true });
    }
    mouseHoverChain = [];
    touchHoverOrder.length = 0;
    state.presses.clear();
    state.implicitSuppressed.clear();
    state.pointerTypes.clear();
    state.duplicateMouse.clear();
    state.lastClick = null;
    state.lastHit = null;
    applyEffectiveHover();
    recomputeActiveChain();
  }

  function connect() {
    if (state.disposed) return false;
    if (state.connected) return false;
    if (!platform || typeof platform.onInput !== 'function') {
      throw new TypeError('air-input bridge connect() requires platform.onInput');
    }
    const unsubscribe = platform.onInput((normalized) => {
      handleInput(normalized);
    });
    state.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null;
    state.connected = true;
    stats.connects += 1;
    return true;
  }

  function disconnect() {
    if (!state.connected) return false;
    const off = state.unsubscribe;
    state.unsubscribe = null;
    state.connected = false;
    if (off) {
      try {
        off();
      } catch {
        stats.errors += 1;
      }
    }
    clearTransient();
    stats.disconnects += 1;
    return true;
  }

  function dispose() {
    if (state.disposed) return false;
    if (state.connected) disconnect();
    state.disposed = true;
    syncFocusObserver();
    bridgeFocusNodes.clear();
    clearTransient();
    for (const [node, entry] of state.captureApi.entries()) {
      restoreCaptureApi(node, entry);
    }
    state.captureApi.clear();
    stats.disposes += 1;
    return true;
  }

  function handleInput(ev) {
    stats.received += 1;
    if (state.disposed) {
      stats.ignored += 1;
      return false;
    }
    const norm = readNormalized(ev);
    if (!norm) {
      stats.invalid += 1;
      return false;
    }
    reconcileFocusPseudo();
    let result = false;
    switch (norm.type) {
      case 'pointerdown': result = handlePointerDown(norm); break;
      case 'pointermove': result = handlePointerMove(norm); break;
      case 'pointerup': result = handlePointerUp(norm); break;
      case 'pointercancel': result = handlePointerCancel(norm); break;
      case 'mousedown': result = handleMouseDown(norm); break;
      case 'mousemove': result = handleMouseMove(norm); break;
      case 'mouseup': result = handleMouseUp(norm); break;
      case 'touchstart':
      case 'touchmove':
      case 'touchend':
      case 'touchcancel':
        result = handleTouch(norm);
        break;
      case 'wheel': result = handleWheel(norm); break;
      case 'contextmenu': result = handleContextMenu(norm); break;
      case 'keydown': result = handleKey(norm, 'keydown'); break;
      case 'keyup': result = handleKey(norm, 'keyup'); break;
      default:
        stats.ignored += 1;
        return false;
    }
    stats.handled += 1;
    return result === true;
  }

  function getState() {
    const pointers = [];
    for (const press of state.presses.values()) {
      pointers.push({
        key: press.key,
        channel: press.channel,
        pointerId: press.pointerId,
        pointerType: press.pointerType,
        isPrimary: press.isPrimary,
        target: press.downTarget,
        downX: press.downX,
        downY: press.downY,
        x: press.lastX,
        y: press.lastY,
        moved: press.moved,
        button: press.button,
        buttons: press.buttons,
      });
    }
    const captures = [];
    for (const [pointerId, target] of state.captures.entries()) {
      captures.push({ pointerId, target });
    }
    return {
      connected: state.connected,
      disposed: state.disposed,
      viewport: resolveViewport(),
      activeElement: doc.activeElement || null,
      hovered: hoverChain.length ? hoverChain[0] : null,
      hoverChain: hoverChain.slice(),
      activeChain: activeChain.slice(),
      pointers,
      captures,
      lastHit: state.lastHit
        ? { target: state.lastHit.target, path: state.lastHit.path.slice(), x: state.lastHit.x, y: state.lastHit.y }
        : null,
      lastClick: state.lastClick
        ? {
          target: state.lastClick.target,
          detail: state.lastClick.detail,
          x: state.lastClick.x,
          y: state.lastClick.y,
          timeStamp: state.lastClick.timeStamp,
        }
        : null,
      lastEvent: state.lastEvent ? { ...state.lastEvent } : null,
      stats: { ...stats },
    };
  }

  return {
    connect,
    disconnect,
    handleInput,
    getState,
    dispose,
    setPointerCapture,
    releasePointerCapture,
    hasPointerCapture,
  };
}
