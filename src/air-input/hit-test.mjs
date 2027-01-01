/**
 * air-input 命中测试：按 air-vnode 树 + 布局矩形 + 计算样式求最上层可接收指针事件的元素。
 * 纯函数、零外部依赖；布局与样式一律经注入回调读取，不访问任何宿主全局能力。
 *
 * 命中排除规则（与绘制/浏览器语义对齐）：
 * - `display: none`：跳过节点本身与整棵子树；
 * - `pointer-events: none`：跳过节点自身的矩形判定，继续判定其后代与下层兄弟（可穿透）。
 *   子节点继承该值，除非显式写出非 `none` 值（如 `auto`）——同理 `visibility`
 *   也是继承属性，显式 `visible` 子孙可穿透 `hidden` 祖先（`readStyleInfo` 的
 *   `pointerState`/`visibilityState` 为三态：`none`/`hidden`、`auto`/`visible`
 *   与 `null`=未声明须继承；空样式对象（未声明）不同于已结算的 StyleRecord/
 *   computed 槽，遍历以父 ctx 继承值判定）。显式 `inherit` 等全局关键字
 *   不产生显式值（继承祖先）；`initial` 解析为初始值（`auto`/`visible`）；
 *   「存在但不可分类」的原始值按 CSS 初始 `auto` 兜底（与 `air-vnode` 口径一致）；
 * - `visibility: hidden | collapse`：跳过节点自身；子节点按继承后的有效值判定，
 *   显式 `visibility: visible` 的子孙仍可命中（CSS 规则）；
 * - `clipRect`：节点及其后代的可用区域与祖先裁剪逐层求交，点落在裁剪外则整棵子树不参与命中；
 * - `overflow: hidden/scroll/auto/clip`：逐轴以节点布局盒为裁剪矩形约束溢出后代
 *   （含上溯到该节点自身的命中判定）；`absolute` 后代只受其包含块（最近定位
 *   祖先）及以上祖先的裁剪约束，包含块之下的内层裁剪祖先不约束（CSS 规则，
 *   无定位祖先时含块为初始含块、逃逸全部内层裁剪）；`fixed` 后代在无变换祖先
 *   时逃逸（与 `air-vnode` 同口径）；
 * - 文本节点命中后上溯到最近父元素作为事件目标（文本不是事件目标）。
 *
 * 变换（transform，见 transform.mjs）：
 * - 节点局部矩阵来源（按优先级取首个有效非恒等矩阵）：布局记录自身的 `localMatrix`、
 *   原始布局记录的 `transform`（字符串/数组/矩阵对象）、`matrix` 字段或 `boxExtrasOf`/`getBoxExtras`
 *   返回记录上的 `localMatrix` / `transform` / `matrix`（`node.localMatrix` 在布局记录未给出
 *   `localMatrix` 时作为 `localMatrix` 来源）；均无有效局部矩阵时读取样式：普通样式对象的
 *   `style.transform`（矩阵数组/对象/CSS 字符串）或 `style.transformRef`，StyleRecord v2 的
 *   side-ref 字 110（`STYLE_V2_SIDE_REF.transformTableId`）句柄经 v2 侧表
 *   `sideTables.transform` / `sideTables.transforms` 解析；入参未提供
 *   侧表时回退到文档级 `doc._transformSideTables`（对象或返回对象的函数，与桥 `resolveSideTables`
 *   同一契约），显式入参优先；入参显式传 `sideTables: null`（或 getter 返回 null）表示「无覆盖」，
 *   同样回退到文档级侧表（不表示禁用）；矩阵约定 `[a, b, c, d, tx, ty]`（CSS matrix(a,b,c,d,e,f)）。
 * - 默认布局读取中节点 `getBoundingClientRect()` 返回零面积盒（零桩）时穿透到 `doc._layoutProvider`
 *   继续查找真实几何；`_layoutRect()` 的结果（air-vnode 真实几何入口）优先且不被该回退覆盖。
 * - 多矩形（multi-rect）：布局返回数组/类数组矩形列表（`getLayoutOf` 或 `_layoutRects()`）时
 *   逐矩形判定，任一矩形命中即命中；节点 `clipRect` 仍按首矩形口径应用（见 `boxesFromRaw`）。
 * - transform-origin 取 `style.transformOrigin` / `style['transform-origin']`（含嵌套的
 *   `style.boxExtras.transformOrigin`），其次入参 `boxExtrasOf` / `getBoxExtras` 回调，再次布局
 *   记录 / 节点上的 `transformOrigin` / `transform-origin` / `origin`，缺省按 CSS 默认 50% 50%（盒中心）。
 * - 命中：把指针逆变换回节点未变换的文档空间，再与布局盒矩形做原半开区间判定（旋转/缩放/平移/斜切/矩阵组合
 *   都是精确四边形判定，而非 AABB）；奇异矩阵（如 scale(0)，行列式≈0）下该节点布局盒不可命中
 *   （若其变换来自 `style.transform` 且不沿子树累乘，子孙仍按各自局部坐标独立判定）。
 * - 圆角矩形：样式或旁路记录声明非零 `borderRadius` / `border-radius`（或 `borderTopLeftRadius` 等四角
 *   长手、`radius` 数值）时，在元素未变换局部盒坐标系内按四角椭圆角做包含判定（CSS 圆角裁剪语义）；
 *   未声明圆角（缺省/0）保持原半开矩形判定契约。StyleRecord 的数值槽不解析圆角（保持矩形契约）。
 * - 裁剪：节点自身 `clipRect` 经其变换矩阵变换四角取 AABB 后再与祖先裁剪求交（与既有变换 clip 口径一致）；
 *   文本节点沿用父元素/祖先链有效变换。
 * - 累乘口径：`localMatrix` 是场景图局部到父空间矩阵，沿祖先链按 `world = parentLocal ∘ ownLocal`
 *   复合后作用于节点自身盒、子孙盒及文本；样式 `transform` 保持既有「只作用于节点自身布局盒与自身
 *   clipRect、不沿子树累乘」的口径（与每节点独立样式矩阵及既有测试钉一致）。
 * - 无变换/恒等矩阵/非法变换保持原有未变换分支（结果与无变换时一致）。
 *
 * 层叠（z-index）模型（有意的简化、确定性）：
 * - 有效 zIndex 仅在定位元素（`position` 非 `static`）或 flex/grid 项上生效；静态非弹性项的
 *   zIndex 按 CSS 忽略，留在常规流。无 `position` 字段时沿用旧行为（zIndex 直接生效），
 *   仅显式 `static` 触发忽略以保证向后兼容。「flex/grid 项」在命中遍历中按父节点解析
 *   （父元素 `display` 为 flex/inline-flex/grid/inline-grid 时其子元素即项，`visit` 以父 ctx
 *   判定），合成标志 `isFlexItem`/`isGridItem` 与元素自身 display 仍兼容其旧语义；
 *   `readStyleInfo(style)` 单参数调用无父上下文，静态项按非弹性项处理（合成标志除外）。
 * - 层叠上下文由有效非零 zIndex、或形成上下文的样式（`opacity < 1`、非恒等/非 `none` 的
 *   `transform`、或 `isolation: isolate`）开启；`readStyleInfo` 的
 *   `stackingContext` / `effectiveZ` 字段即有效值，后者无有效值时为 0。上下文节点将其
 *   整棵子树键在自身键之后（`baseKey`），后代 zIndex 不再与上下文外兄弟跨界比较（CSS 隔离）。
 *   StyleRecord v2 特例：side-ref 字 110 只要非 0/非 `0xffffffff` 即按形成上下文处理（句柄本身
 *   无矩阵可判恒等），对象形态 `transform` 同理——二者会因句柄/对象存在而隔离子树，
 *   与对象字符串形态需矩阵非恒等才形成上下文不同，属有意保守口径。
 * - 同一层叠上下文内的绘制/命中优先级由扁平键 `[layer, zIndex, preorder]` 决定：
 *   - layer 0：负 zIndex 上下文（z 升序，越接近 0 越在上）；
 *   - layer 1：常规流元素（按前序树序，后者在上，后代在后代之上）；
 *   - layer 2：正 zIndex 上下文（z 升序，越大越在上）。
 * - 上下文节点内部的后代键在其键之后继续追加；键按字典序比较，越大越在上；
 *   同 z 同层按前序树序决胜（DOM 中靠后的在上）。
 * - 未设置 zIndex 的普通重叠场景退化为「后者在上、子在上、可穿透」的常规命中顺序。
 *
 * 规范实现与 air-vnode 委托（M194）：
 * - 本文件是唯一命中测试实现（遍历、几何、样式三态、变换、层叠、裁剪）。
 *   `src/air-vnode/hit-test.mjs` 只做再导出，不再维护第二份拷贝。
 * - 遍历同时服务 `hitTestDocument`（最上层目标 + 元素路径）与
 *   `collectHitElementsAtPoint`（按层叠从最上层到最下层列出全部命中元素，
 *   按元素去重；文本命中归并到父元素），两者共用同一遍历/排序/裁剪路径。
 * - air-vnode 文档面语义一并保留：`display: contents` 元素自身不参与命中、
 *   子节点照常判定；`[hidden]` 属性（无显式 display 时）与
 *   `input[type=hidden]` 剪枝；`template` 与 script/style/head/meta/link/title/base
 *   等不渲染标签跳过；`childNodes` 迭代前做全长快照（绕开遍历期 mutation）、
 *   祖先链 onPath 断环、深度上限 256 与 MAX_VISITED 访问预算、命中元素去重。
 *   共享节点在不同父上下文下逐上下文重新判定（继承语义要求如此）。
 */

import {
  cornerRadiusPair as canonicalCornerRadiusPair,
  expandBorderRadiusValues,
  pointInRoundedRect,
  scaleCornerRadiiForOverlap,
} from '../air-contracts/border-radius-geom.mjs';
import {
  DISPLAY, OVERFLOW, POSITION, POINTER_EVENTS, VISIBILITY,
} from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_KIND,
  STYLE_V2_REV1_WORD,
  STYLE_V2_SIDE_REF,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import { VStyleDeclaration } from '../air-vnode/style.mjs';
import {
  compareStackKeys, intersectRects, normalizeLayoutBox,
} from './geometry.mjs';
import {
  composeTransformMatrix, inverseTransform, isIdentityTransform, multiplyTransforms,
  normalizeTransformMatrix, readStyleTransform, resolveTransformOrigin, transformRectAabb,
} from './transform.mjs';

const EMPTY_STYLE_INFO = Object.freeze({
  displayNone: false,
  visibilityHidden: false,
  pointerEventsNone: false,
  // 旧形状的三态扩展经访问器惰性给出（见下方 defineProperty）：`deepEqual`
  // 不枚举，遍历侧恒以显式声明优先（见 resolveVisibilityState 等）。
  zIndex: 0,
  effectiveZ: 0,
  stackingContext: false,
});

const MAX_VISITED = 1000000;
const MAX_CHAIN_DEPTH = 256;
const MAX_BOXES = 64;
const NEVER_RENDERED_TAGS = new Set(['script', 'style', 'head', 'meta', 'link', 'title', 'base']);
const PROVIDER_TABLE_NAMES = ['boxes', 'rects', 'layoutBoxes'];

// 三态字段在旧形状上以非枚举访问器挂载：对外 `readStyleInfo` 的可枚举键
// 与既有几何断言逐字一致（`Object.keys`/`deepEqual` 不见新键），但遍历
// 内部可读出显式声明。`visibilityState`: 'hidden'|'visible'|null；
// `pointerState`: 'none'|'auto'|null（null = 未声明，须按祖先继承）。
// M56 round2: each field is defined individually with a direct descriptor
// literal (no loop + intermediate array) — defineProperty dominates the
// VStyleDeclaration profile since every hit test runs it per element.
// Per-field try/catch preserves the legacy failure mode exactly: a field
// whose definition throws (frozen/sealed target) stays absent (reads as
// undefined -> resolve* fallbacks apply), and later fields still install.
function defineStateAccessors(obj, visibilityState, pointerState, overflowClipX, overflowClipY, positionStr, displaySpecified, displayContents) {
  try {
    Object.defineProperty(obj, 'visibilityState', {
      enumerable: false, configurable: true, writable: false, value: visibilityState,
    });
  } catch { /* 冻结/密封目标按无扩展字段处理（遍历侧有回退） */ }
  try {
    Object.defineProperty(obj, 'pointerState', {
      enumerable: false, configurable: true, writable: false, value: pointerState,
    });
  } catch { /* 同上 */ }
  try {
    Object.defineProperty(obj, 'overflowClipX', {
      enumerable: false, configurable: true, writable: false, value: overflowClipX,
    });
  } catch { /* 同上 */ }
  try {
    Object.defineProperty(obj, 'overflowClipY', {
      enumerable: false, configurable: true, writable: false, value: overflowClipY,
    });
  } catch { /* 同上 */ }
  try {
    Object.defineProperty(obj, 'positionStr', {
      enumerable: false, configurable: true, writable: false, value: positionStr,
    });
  } catch { /* 同上 */ }
  try {
    Object.defineProperty(obj, 'displaySpecified', {
      enumerable: false, configurable: true, writable: false, value: displaySpecified === true,
    });
  } catch { /* 同上 */ }
  try {
    Object.defineProperty(obj, 'displayContents', {
      enumerable: false, configurable: true, writable: false, value: displayContents === true,
    });
  } catch { /* 同上 */ }
  return obj;
}

// 遍历侧三态回退：`readStyleInfo` 返回对象上的非枚举扩展读不到时（空样式/
// 旧供给形状），按布尔字段回推——`pointerEventsNone`/`visibilityHidden` 为显式
// `none`/`hidden`，否则视为未声明（null，继承祖先）。StyleRecord 与已结算
// computed（含空样式 0 槽）走扩展字段（恒有显式值）。
function resolveVisibilityState(info) {
  if (!info || typeof info !== 'object') return null;
  if (info.visibilityState !== undefined) return info.visibilityState;
  return info.visibilityHidden ? 'hidden' : null;
}

function resolvePointerState(info) {
  if (!info || typeof info !== 'object') return null;
  if (info.pointerState !== undefined) return info.pointerState;
  return info.pointerEventsNone ? 'none' : null;
}

const NO_OVERFLOW_CLIPS = Object.freeze({ overflowClipX: false, overflowClipY: false });
function resolveOverflowClips(info) {
  if (!info || typeof info !== 'object') return NO_OVERFLOW_CLIPS;
  const clipX = info.overflowClipX === true;
  const clipY = info.overflowClipY === true;
  if (!clipX && !clipY) return NO_OVERFLOW_CLIPS;
  return { overflowClipX: clipX, overflowClipY: clipY };
}

function resolvePositionStr(info) {
  if (!info || typeof info !== 'object') return null;
  return typeof info.positionStr === 'string' && info.positionStr !== '' ? info.positionStr : null;
}

const GLOBAL_CSS_KEYWORDS = new Set(['inherit', 'unset', 'revert', 'revert-layer']);

// 逐轴 overflow 是否裁剪：hidden/scroll/auto/clip 任一 token 命中即裁剪（与
// air-vnode/hit-test 的 axisClips 同口径）；数值走 OVERFLOW 枚举；非法值不裁剪。
const CLIP_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay']);

function positionStringOf(rawPosition) {
  if (typeof rawPosition === 'string') {
    const s = lowerString(rawPosition);
    return s === '' ? null : s;
  }
  if (typeof rawPosition === 'number' && Number.isFinite(rawPosition)) {
    if (rawPosition === POSITION.STATIC) return 'static';
    if (rawPosition === POSITION.RELATIVE) return 'relative';
    if (rawPosition === POSITION.ABSOLUTE) return 'absolute';
    if (rawPosition === POSITION.FIXED) return 'fixed';
    if (rawPosition === POSITION.STICKY) return 'sticky';
    return null;
  }
  return null;
}

function positionStringFromCode(position) {
  if (position === POSITION.STATIC) return 'static';
  if (position === POSITION.RELATIVE) return 'relative';
  if (position === POSITION.ABSOLUTE) return 'absolute';
  if (position === POSITION.FIXED) return 'fixed';
  if (position === POSITION.STICKY) return 'sticky';
  return null;
}

function isPositionedStr(positionStr) {
  return positionStr === 'relative' || positionStr === 'absolute'
    || positionStr === 'fixed' || positionStr === 'sticky';
}

// overflow 裁剪矩形求交：保留矩形，仅收紧被裁剪轴（与祖先裁剪求交）。
// 未裁剪轴用 ±Infinity 表示无界；求交/包含必须逐轴按无穷安全方式计算
// （`-Infinity + Infinity` 为 NaN，直接走 geometry 的 intersectRects 会误杀）。
function axisClipIntersect(clip, rect, clipX, clipY) {
  if (!rect) return clip || null;
  const bounded = {
    x: clipX ? rect.x : Number.NEGATIVE_INFINITY,
    y: clipY ? rect.y : Number.NEGATIVE_INFINITY,
    width: clipX ? rect.width : Number.POSITIVE_INFINITY,
    height: clipY ? rect.height : Number.POSITIVE_INFINITY,
  };
  if (!clip) {
    return (clipX || clipY) ? bounded : null;
  }
  const left = Math.max(clip.x, bounded.x);
  const top = Math.max(clip.y, bounded.y);
  const right = Math.min(
    clip.width === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : clip.x + clip.width,
    bounded.width === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : bounded.x + bounded.width,
  );
  const bottom = Math.min(
    clip.height === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : clip.y + clip.height,
    bounded.height === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : bounded.y + bounded.height,
  );
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0)) return null;
  return { x: left, y: top, width, height };
}

function clipContainsPoint(rect, px, py) {
  if (!rect) return false;
  // 裁剪矩形均由归一化路（intersectRects/axisClipIntersect/transformRectAabb）产出，
  // 分量恒有限（仅溢出轴以 ±Infinity 表示无界），px/py 已在入口校验有限：
  // 直接内联半开判定，不再走 rectContainsPoint 的逐分量 finite 复核。
  const right = rect.width === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY : rect.x + rect.width;
  const bottom = rect.height === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY : rect.y + rect.height;
  return px >= rect.x && px < right && py >= rect.y && py < bottom;
}

function safeGetProp(obj, key) {
  try {
    return obj && typeof obj === 'object' ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

// 圆角解析与缩放统一走 air-contracts/border-radius-geom.mjs 的规范实现
// （TRBL 展开、`/` 椭圆角、`%` 基准与 CSS 全局重叠缩放只维护一份）；
// 此处仅保留命中层既有语义：`em`/`rem` 同源于已读 fontSize，负数/非法
// token 不猜测（规范模块返回 null / [0,0]，与此前本地解析等价）。
// 把单个角的值（'10px'、'10px 20px'、数字等）解析为椭圆半径对 [rx, ry]。
function cornerRadiusPair(raw, w, h, fontSize) {
  return canonicalCornerRadiusPair(raw, w, h, { fontSize });
}

// 解析 border-radius 简写（支持 `/` 斜杠椭圆角与 1~4 值 TRBL 展开），返回 [[rx,ry] x 4: TL,TR,BR,BL]。
function parseRadiusShorthand(raw, w, h, fontSize) {
  return expandBorderRadiusValues(raw, { width: w, height: h, fontSize });
}

// 读取元素圆角（TL,TR,BR,BL 椭圆半径对），全零/未声明返回 null（走原矩形半开区间判定契约）。
// 优先级：样式 `borderRadius`/`border-radius`/`radius` 简写 > 四角长手 > boxExtras 圆角字段。
function borderRadiiOf(style, extras, box) {
  if (!box) return null;
  const w = box.width;
  const h = box.height;
  if (!(w > 0) || !(h > 0)) return null;
  const fsRaw = safeGetProp(style, 'fontSize') ?? safeGetProp(extras, 'fontSize');
  const fontSize = typeof fsRaw === 'string' ? Number.parseFloat(fsRaw) : (Number(fsRaw) || 16);
  const candidates = [style, extras];
  for (const src of candidates) {
    if (!src || typeof src !== 'object' || isStyleRecordLike(src)) continue;
    const shorthand = safeGetProp(src, 'borderRadius') ?? safeGetProp(src, 'border-radius')
      ?? safeGetProp(src, 'radius');
    if (shorthand !== undefined && shorthand !== null && shorthand !== '') {
      const pairs = parseRadiusShorthand(shorthand, w, h, fontSize);
      if (pairs) {
        if (pairs.some(([rx, ry]) => rx > 0 && ry > 0)) return normalizeRadiiForBox(pairs, w, h);
        if (src !== style || (safeGetProp(style, 'borderTopLeftRadius') === undefined
          && safeGetProp(style, 'border-top-left-radius') === undefined)) continue;
      }
    }
    const tlRaw = safeGetProp(src, 'borderTopLeftRadius') ?? safeGetProp(src, 'border-top-left-radius');
    const trRaw = safeGetProp(src, 'borderTopRightRadius') ?? safeGetProp(src, 'border-top-right-radius');
    const brRaw = safeGetProp(src, 'borderBottomRightRadius') ?? safeGetProp(src, 'border-bottom-right-radius');
    const blRaw = safeGetProp(src, 'borderBottomLeftRadius') ?? safeGetProp(src, 'border-bottom-left-radius');
    if (tlRaw !== undefined || trRaw !== undefined || brRaw !== undefined || blRaw !== undefined) {
      const tl = cornerRadiusPair(tlRaw, w, h, fontSize);
      const tr = cornerRadiusPair(trRaw, w, h, fontSize);
      const br = cornerRadiusPair(brRaw, w, h, fontSize);
      const bl = cornerRadiusPair(blRaw, w, h, fontSize);
      if ([tl, tr, br, bl].some(([rx, ry]) => rx > 0 && ry > 0)) {
        return normalizeRadiiForBox([tl, tr, br, bl], w, h);
      }
    }
  }
  return null;
}

// CSS Backgrounds 3 §5.1：相邻圆角之和超出边长时按同一全局因子 f 同步
// 缩放全部半径（规范实现见 border-radius-geom.mjs，禁止逐角钳制）。
function normalizeRadiiForBox(pairs, w, h) {
  return scaleCornerRadiiForOverlap(pairs, w, h) || pairs;
}

// 未变换局部坐标系下的圆角矩形包含判定（调用方已完成半开边界判定）：
// 四角椭圆方程统一在规范模块 pointInRoundedRect（默认半开边界，与
// 调用方既有矩形契约一致）；退化角（rx/ry 为 0）按尖角处理不除零。
function roundedLocalContains(box, radii, px, py) {
  return pointInRoundedRect(px, py, box, radii);
}

// A StyleRecord v2 row (128 words) is the only typed style row read here.
// Retired 80-word v1 records (S6-5d) are never read through the v1 slot table:
// they fall through to the plain-object reader, whose property probes find no
// fields and yield CSS defaults (visible / auto / no transform).
function isStyleRecordLike(style) {
  if (!style || typeof style !== 'object') return false;
  if (typeof ArrayBuffer !== 'undefined') {
    if (style instanceof ArrayBuffer) return style.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4;
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' && style.length >= STYLE_RECORD_V2_STRIDE_WORDS;
    }
  }
  return !!(style.f32 && style.u32 && typeof style.u32.length === 'number'
    && style.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS);
}

// StyleRecord v2 (128-word) readers: v1 80-word slots do not line up with v2
// layout/paint/ref words (word 0 is schemaRev, word 1 is the v2 display enum,
// visibility/pointer-events are paint words 87/88, transform ref is side-ref
// word 110). Paint word indices mirror STYLE_V2_PAINT_WORD in the Rust
// style kernel (air_style_resolve v2 emission; air-input cannot import air-style).
const V2_PAINT_VISIBILITY = 87;
const V2_PAINT_POINTER_EVENTS = 88;

// v2 display enum word (STYLE_V2_ENUM.display) -> legacy DISPLAY code. v2
// keywords without a legacy slot (list-item, flow-root) degrade to BLOCK.
const V2_DISPLAY_TO_LEGACY = Object.freeze([
  DISPLAY.BLOCK, DISPLAY.NONE, DISPLAY.BLOCK, DISPLAY.INLINE, DISPLAY.INLINE_BLOCK,
  DISPLAY.FLEX, DISPLAY.INLINE_FLEX, DISPLAY.GRID, DISPLAY.INLINE_GRID, DISPLAY.TABLE,
  DISPLAY.BLOCK, DISPLAY.CONTENTS, DISPLAY.INLINE_TABLE, DISPLAY.TABLE_CELL, DISPLAY.BLOCK,
]);
// rev1+ word 120 displayOverride (STYLE_V2_REV1_DISPLAY_OVERRIDE) -> legacy DISPLAY code.
const V2_DISPLAY_OVERRIDE_TO_LEGACY = Object.freeze([
  DISPLAY.BLOCK, DISPLAY.NONE, DISPLAY.BLOCK, DISPLAY.INLINE, DISPLAY.INLINE_BLOCK,
  DISPLAY.FLEX, DISPLAY.INLINE_FLEX, DISPLAY.GRID, DISPLAY.INLINE_GRID, DISPLAY.TABLE,
  DISPLAY.INLINE_TABLE, DISPLAY.BLOCK, DISPLAY.CONTENTS, DISPLAY.BLOCK,
  DISPLAY.TABLE_ROW, DISPLAY.TABLE_ROW_GROUP, DISPLAY.TABLE_HEADER_GROUP,
  DISPLAY.TABLE_FOOTER_GROUP, DISPLAY.TABLE_CAPTION, DISPLAY.TABLE_COLUMN,
  DISPLAY.TABLE_COLUMN_GROUP, DISPLAY.TABLE_CELL,
]);
// v2 position / overflow enum words are 1-based (0 = unset sentinel) and share
// the legacy enum order (position static..sticky, overflow visible..clip).
const V2_POSITION_TO_LEGACY = Object.freeze([
  POSITION.STATIC, POSITION.STATIC, POSITION.RELATIVE, POSITION.ABSOLUTE, POSITION.FIXED, POSITION.STICKY,
]);
const V2_OVERFLOW_TO_LEGACY = Object.freeze([
  OVERFLOW.VISIBLE, OVERFLOW.VISIBLE, OVERFLOW.HIDDEN, OVERFLOW.SCROLL, OVERFLOW.AUTO, OVERFLOW.CLIP,
]);

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);

function readV2F32(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  return V2_F32_SCRATCH[0];
}

function styleWordLength(style) {
  try {
    if (style instanceof ArrayBuffer) return Math.floor(style.byteLength / 4);
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' ? style.length : Math.floor(style.byteLength / 4);
    }
    if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number') {
      return style.u32.length;
    }
  } catch { return 0; }
  return 0;
}

function isV2StyleRecordLike(style) {
  return !!style && typeof style === 'object' && styleWordLength(style) >= STYLE_RECORD_V2_STRIDE_WORDS;
}

function v2WordsOf(style) {
  try {
    if (style instanceof ArrayBuffer) {
      if (style.byteLength < STYLE_RECORD_V2_STRIDE_WORDS * 4) return null;
      return new Uint32Array(style, 0, STYLE_RECORD_V2_STRIDE_WORDS);
    }
    if (ArrayBuffer.isView(style)) {
      if (style instanceof Uint32Array) {
        return style.length >= STYLE_RECORD_V2_STRIDE_WORDS
          ? style.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS) : null;
      }
      if (style.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
        return new Uint32Array(style.buffer, style.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
      }
      return null;
    }
    if (style && typeof style === 'object' && style.u32 && typeof style.u32.length === 'number'
      && style.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
      return style.u32;
    }
  } catch { return null; }
  return null;
}

function v2DisplayCodeOf(words) {
  const rev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
  if (rev >= 1 && rev <= 3) {
    const override = words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
    if (override !== 0) {
      const mapped = V2_DISPLAY_OVERRIDE_TO_LEGACY[override];
      return mapped === undefined ? DISPLAY.BLOCK : mapped;
    }
  }
  const base = words[STYLE_V2_WORD.DISPLAY] >>> 0;
  const mapped = V2_DISPLAY_TO_LEGACY[base];
  return mapped === undefined ? DISPLAY.BLOCK : mapped;
}

function styleDisplayCodeOf(style) {
  if (isV2StyleRecordLike(style)) {
    const words = v2WordsOf(style);
    if (words) return v2DisplayCodeOf(words);
  }
  // Retired v1 slots are never read; an unreadable typed row has no flex/grid
  // container semantics (CSS default display is block).
  return DISPLAY.BLOCK;
}

function zIndexApplies(positionValue, displayValue, hasPositionField) {
  // 显式 static 时 zIndex 不适用（CSS）；缺字段时保持旧行为直接生效；
  // flex/grid 容器项（display flex/grid 家族）同样适用。StyleRecord 恒有 POSITION
  // 槽位（默认 STATIC=0），但旧语义对记录直接生效，故须以字段存在性区分：
  // hasPositionField=false 时直接生效。容器项的父级 display 由 visit 传入（见 resolveEffectiveZ）。
  if (!hasPositionField) return true;
  if (positionValue === POSITION.STATIC) {
    return displayValue === DISPLAY.FLEX || displayValue === DISPLAY.INLINE_FLEX
      || displayValue === DISPLAY.GRID || displayValue === DISPLAY.INLINE_GRID;
  }
  return true;
}

function isFlexGridDisplayValue(display) {
  if (display === DISPLAY.FLEX || display === DISPLAY.INLINE_FLEX
    || display === DISPLAY.GRID || display === DISPLAY.INLINE_GRID) return true;
  return FLEX_GRID_DISPLAYS.has(lowerString(display) || '');
}

function isFlexGridContainerStyle(style) {
  if (!style || typeof style !== 'object') return false;
  try {
    if (isStyleRecordLike(style)) {
      const display = styleDisplayCodeOf(style);
      return display === DISPLAY.FLEX || display === DISPLAY.INLINE_FLEX
        || display === DISPLAY.GRID || display === DISPLAY.INLINE_GRID;
    }
    // M56 round2: on settled VStyleDeclarations the display value comes from
    // `_entries` directly (the proxy freezes `display` to the stored string
    // or '' — see readEntriesStyleInfo parity). isFlexGridDisplayValue('' )
    // is false, identical to the legacy read of an undeclared display.
    const settled = settledEntriesMap(style);
    if (settled) return isFlexGridDisplayValue(settled.get('display'));
    let display = style.display;
    if (display === undefined) display = style['display'];
    return isFlexGridDisplayValue(display);
  } catch {
    return false;
  }
}

// visit 专用：static 项的 zIndex 是否因父级 flex/grid 容器而生效（父 display 解析）。
// 仅在 info 已判为零（显式 static 被忽略）时调用；不改 readStyleInfo 的单样本语义。
function resolveEffectiveZ(rawStyle, info, parentIsFlexGrid) {
  if (typeof info.effectiveZ === 'number' && info.effectiveZ !== 0) return info.effectiveZ;
  if (!parentIsFlexGrid || !rawStyle || typeof rawStyle !== 'object') return info.effectiveZ || 0;
  try {
    if (isStyleRecordLike(rawStyle)) {
      // StyleRecord 旧语义：zIndex 对默认 STATIC 记录直接生效，info 已含其有效值，不重复解析。
      return info.effectiveZ || 0;
    }
    let rawZ = rawStyle.zIndex;
    if (rawZ === undefined) rawZ = rawStyle['z-index'];
    if (typeof rawZ === 'number' && Number.isFinite(rawZ)) return Math.trunc(rawZ);
    if (typeof rawZ === 'string') {
      const text = rawZ.trim();
      if (text !== '' && text.toLowerCase() !== 'auto') {
        const parsed = Number(text);
        if (Number.isFinite(parsed)) return Math.trunc(parsed);
      }
    }
  } catch {
    return info.effectiveZ || 0;
  }
  return info.effectiveZ || 0;
}

function readV2RecordStyleInfo(words) {
  const display = v2DisplayCodeOf(words);
  const visibility = words[V2_PAINT_VISIBILITY] >>> 0;
  const pointerEvents = words[V2_PAINT_POINTER_EVENTS] >>> 0;
  const zIndexKind = words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
  const zIndex = zIndexKind === STYLE_V2_KIND.zIndex.integer
    ? (words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0) : 0;
  const positionCode = words[STYLE_V2_WORD.POSITION] >>> 0;
  const position = positionCode <= 5 ? V2_POSITION_TO_LEGACY[positionCode] : POSITION.STATIC;
  const visibilityState = (visibility === VISIBILITY.HIDDEN || visibility === VISIBILITY.COLLAPSE)
    ? 'hidden' : 'visible';
  const pointerState = pointerEvents === POINTER_EVENTS.NONE ? 'none' : 'auto';
  const oxCode = words[STYLE_V2_WORD.OVERFLOW_X] >>> 0;
  const oyCode = words[STYLE_V2_WORD.OVERFLOW_Y] >>> 0;
  const ox = oxCode <= 5 ? V2_OVERFLOW_TO_LEGACY[oxCode] : OVERFLOW.VISIBLE;
  const oy = oyCode <= 5 ? V2_OVERFLOW_TO_LEGACY[oyCode] : OVERFLOW.VISIBLE;
  const clipAxis = (v) => v === OVERFLOW.HIDDEN || v === OVERFLOW.CLIP
    || v === OVERFLOW.SCROLL || v === OVERFLOW.AUTO;
  const overflowClipX = clipAxis(ox);
  const overflowClipY = clipAxis(oy);
  const effectiveZ = zIndexApplies(position, display, position !== POSITION.STATIC) ? zIndex : 0;
  let opacity = 1;
  if ((words[STYLE_V2_WORD.OPACITY_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
    const op = readV2F32(words, STYLE_V2_WORD.OPACITY_VALUE);
    if (typeof op === 'number' && Number.isFinite(op)) opacity = op;
  }
  const ref = words[STYLE_V2_SIDE_REF.transformTableId] >>> 0;
  const hasTransform = ref !== 0 && ref !== 0xffffffff;
  const stackingContext = effectiveZ !== 0 || opacity < 1 || hasTransform;
  return defineStateAccessors({
    displayNone: display === DISPLAY.NONE,
    visibilityHidden: visibilityState === 'hidden',
    pointerEventsNone: pointerState === 'none',
    zIndex,
    effectiveZ,
    stackingContext,
  }, visibilityState, pointerState, overflowClipX, overflowClipY, positionStringFromCode(position),
  true, display === DISPLAY.CONTENTS);
}

function readRecordStyleInfo(style) {
  const words = v2WordsOf(style);
  if (words) return readV2RecordStyleInfo(words);
  // A typed row whose words cannot be read (malformed / wrong length) fails
  // closed to the empty style info: no v1 slot fallback (S6-5d).
  return EMPTY_STYLE_INFO;
}

function lowerString(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : null;
}

const FLEX_GRID_DISPLAYS = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);

// visibility/pointer-events 三态解析：
// - 'inherit'/'unset'/'revert'/'revert-layer' 等全局关键字不产生显式值（继承祖先），
//   对 pointer-events 而言 `unset` 在 CSS 中等价 inherit（该属性本身可继承）；
// - 'initial' 解析为初始值（visibility: visible / pointer-events: auto），是显式值；
// - 未声明（undefined/null/空串）返回 null（继承）；
// - 不可分类的字符串/其他原始值返回 'auto'/'visible' 兜底（CSS 非法声明被
//   丢弃、computed 回到初始值；与 air-vnode/hit-test 一致）。
function visibilityStateOf(raw) {
  if (raw === undefined || raw === null) return null;
  if (raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 'visible';
    return (raw === VISIBILITY.HIDDEN || raw === VISIBILITY.COLLAPSE) ? 'hidden' : 'visible';
  }
  const v = lowerString(raw);
  if (v === null) return 'visible';
  if (v === '') return 'visible';
  if (GLOBAL_CSS_KEYWORDS.has(v)) return null;
  if (v === 'hidden' || v === 'collapse') return 'hidden';
  return 'visible';
}

function pointerEventsStateOf(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 'auto';
    return raw === POINTER_EVENTS.NONE ? 'none' : 'auto';
  }
  const v = lowerString(raw);
  if (v === null) return 'auto';
  if (v === '') return 'auto';
  if (GLOBAL_CSS_KEYWORDS.has(v)) return null;
  if (v === 'none') return 'none';
  return 'auto';
}

function overflowValueClips(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && (raw === OVERFLOW.HIDDEN || raw === OVERFLOW.CLIP
      || raw === OVERFLOW.SCROLL || raw === OVERFLOW.AUTO);
  }
  if (typeof raw === 'string') {
    if (raw === '') return false;
    // 单 token 快路径（绝大多数声明）：精确命中裁剪值时免 split/filter 数组；
    // 双值简写（如 `hidden visible`）仍走逐 token 判定，语义不变。
    const t = raw.trim().toLowerCase();
    if (t === '') return false;
    if (CLIP_OVERFLOW_VALUES.has(t)) return true;
    if (!/\s/.test(t)) return false;
    return t.split(/\s+/).some((tok) => CLIP_OVERFLOW_VALUES.has(tok));
  }
  return false;
}

function overflowAxisClips(style, camel, kebab, shorthand) {
  let raw;
  try { raw = style[camel]; } catch { raw = undefined; }
  // VStyleDeclaration 对未声明属性返回 ''（非 undefined）：空串视为未声明，
  // 回退 kebab 键后才走 shorthand（如 `overflow: hidden` 展开的双轴条目）。
  if (raw === undefined || raw === null || raw === '') {
    try { raw = style[kebab]; } catch { raw = undefined; }
  }
  if ((raw === undefined || raw === null || raw === '') && shorthand !== undefined) raw = shorthand;
  return overflowValueClips(raw);
}

// 双轴一次读取：camel/kebab/shorthand 的取值与读取顺序同 overflowAxisClips
// （宿主 getter 异常逐轴收敛）。长手均未声明时 shorthand 只读一次、只判一次双轴共用；
// 任一轴有显式长手时另一轴仍按原口径回退（含再次读 shorthand 取值判定）。
function overflowClipsOf(style) {
  let rawX;
  let rawY;
  try { rawX = style.overflowX; } catch { rawX = undefined; }
  try { rawY = style.overflowY; } catch { rawY = undefined; }
  const xUndeclared = rawX === undefined || rawX === null || rawX === '';
  const yUndeclared = rawY === undefined || rawY === null || rawY === '';
  if (xUndeclared || yUndeclared) {
    let kebabX;
    let kebabY;
    if (xUndeclared) {
      try { kebabX = style['overflow-x']; } catch { kebabX = undefined; }
      if (kebabX !== undefined && kebabX !== null && kebabX !== '') rawX = kebabX;
    }
    if (yUndeclared) {
      try { kebabY = style['overflow-y']; } catch { kebabY = undefined; }
      if (kebabY !== undefined && kebabY !== null && kebabY !== '') rawY = kebabY;
    }
  }
  const xDeclared = rawX !== undefined && rawX !== null && rawX !== '';
  const yDeclared = rawY !== undefined && rawY !== null && rawY !== '';
  if (xDeclared && yDeclared) {
    return [overflowValueClips(rawX), overflowValueClips(rawY)];
  }
  let shorthand;
  try { shorthand = style.overflow; } catch { shorthand = undefined; }
  const shortClip = shorthand !== undefined ? overflowValueClips(shorthand) : false;
  return [
    xDeclared ? overflowValueClips(rawX) : shortClip,
    yDeclared ? overflowValueClips(rawY) : shortClip,
  ];
}

function isNoneTokenString(value) {
  // 与 `value.trim().toLowerCase() === 'none'` 等价，但不分配小写副本。
  const t = value.trim();
  if (t.length !== 4) return false;
  return (t.charCodeAt(0) | 32) === 110 && (t.charCodeAt(1) | 32) === 111
    && (t.charCodeAt(2) | 32) === 110 && (t.charCodeAt(3) | 32) === 101;
}

function isContentsTokenString(value) {
  return typeof value === 'string' && lowerString(value) === 'contents';
}

// M56 round2: content snapshot helpers for admitted VStyleDeclarations.
// The declaration mutates `_entries` in place for common single-longhand
// writes (`_setProp` replaces `_entries[idx]` at style.mjs:933 keeping the
// array identity and length), and direct entry mutation
// (`_entries[i][1] = ...`) keeps both identity and element identity. A
// snapshot of name/value/priority for EVERY entry catches all of those at
// any index. Array swaps carrying identical content remain a cache hit —
// the cached values are identical by construction.
function entriesMatchSnapshot(entries, snapshot) {
  if (!Array.isArray(entries)) return false;
  const n = entries.length;
  if (n * 3 !== snapshot.length) return false;
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i];
    if (!Array.isArray(entry)) return false;
    const j = i * 3;
    if (entry[0] !== snapshot[j] || entry[1] !== snapshot[j + 1]) return false;
    const priority = entry[2] === undefined ? '' : entry[2];
    if (priority !== snapshot[j + 2]) return false;
  }
  return true;
}

function snapshotsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// M56 round2 (P2 residual): every property read the entries fast path and
// its settled consumers rely on. Admission compares each read against the
// value derived from `_entries` (see consumedReadValue); any mismatch
// fails closed to legacy reads. A defineProperty-forged prototype object
// whose own fields diverge on ANY consumed read is therefore rejected —
// the admitted residue is exactly the behaviorally-equivalent class
// (all reads agree with `_entries`, hence entries results == legacy
// results), which no in-tree construction produces.
//
// Round 3 (review-m56-input-r3 P2-1) extends the set with the two reads
// the settled consumers additionally perform:
// - `fontSize` (borderRadiiOf resolves em/rem radius tokens against it) —
//   an ordinary longhand, entries-derived like the others;
// - the nested `style.boxExtras.transformOrigin` read (via
//   readCssTransformOriginField in transform-parse.mjs when a transform
//   entry exists). A genuine declaration never stores a real nested
//   object there: a `boxExtras` entry is the STRING the writer stored
//   ('[object Object]' for an object assignment), and strings have no
//   usable transformOrigin, so the legacy nested read is always
//   unusable (undefined) on a genuine declaration — see
//   consumedBoxExtrasTransformOrigin below. Admission therefore
//   requires the nested read to be unusable exactly as on a genuine
//   declaration; a forged nested object is rejected to legacy.
const CONSUMED_STYLE_READS = [
  'display', 'visibility', 'pointerEvents', 'pointer-events',
  'zIndex', 'z-index', 'position', 'opacity', 'isolation',
  'overflowX', 'overflow-x', 'overflowY', 'overflow-y', 'overflow',
  'transform', 'transformRef', 'transformOrigin', 'transform-origin',
  'borderRadius', 'border-radius', 'radius',
  'borderTopLeftRadius', 'border-top-left-radius',
  'borderTopRightRadius', 'border-top-right-radius',
  'borderBottomRightRadius', 'border-bottom-right-radius',
  'borderBottomLeftRadius', 'border-bottom-left-radius',
  'isFlexItem', 'isGridItem', 'fontSize',
];

// The nested boxExtras transformOrigin legacy consumers would obtain:
// readCssTransformOriginField's `usable` predicate (undefined/null and
// empty-or-whitespace strings count as absent). Admission requires the
// nested read to stay unusable, byte-identical to a genuine declaration
// whose boxExtras entry (if any) is a stored string.
function isUsableTransformOriginValue(v) {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
}

// Border-radius corner normalization in the declaration's shorthand
// synthesis (style.mjs normalizeRadiusLonghandValue): 1 token as-is,
// 2 tokens collapsed when equal, anything else -> cannot synthesize.
function normalizeRadiusCornerTokens(value) {
  const tokens = value.trim().split(/\s+/).filter((t) => t !== '');
  if (tokens.length === 1) return tokens[0];
  if (tokens.length === 2) return tokens[0] === tokens[1] ? tokens[0] : `${tokens[0]} ${tokens[1]}`;
  return null;
}

const RADIUS_CORNER_NAMES = [
  'borderTopLeftRadius', 'borderTopRightRadius',
  'borderBottomRightRadius', 'borderBottomLeftRadius',
];

function collapseRadiusValues(values) {
  if (values.length === 4) {
    const [t, r, b, l] = values;
    if (t === r && r === b && b === l) return t;
    if (t === b && r === l) return `${t} ${r}`;
    if (r === l) return `${t} ${r} ${b}`;
    return `${t} ${r} ${b} ${l}`;
  }
  if (values.length === 2) {
    return values[0] === values[1] ? values[0] : `${values[0]} ${values[1]}`;
  }
  return null;
}

// The declaration's borderRadius shorthand synthesis for the four corner
// longhands in the map ('' when any corner is missing or unnormalizable,
// matching _synthesizeShorthand: equal priorities are guaranteed here
// because admission requires the empty priority, so the priority check
// in the genuine synthesis always passes).
function synthesizedBorderRadius(map) {
  const hs = [];
  const vs = [];
  for (const name of RADIUS_CORNER_NAMES) {
    const raw = map.get(name);
    if (raw === undefined) return '';
    const norm = normalizeRadiusCornerTokens(raw);
    if (norm === null) return '';
    const toks = norm.split(' ');
    hs.push(toks[0]);
    vs.push(toks.length === 2 ? toks[1] : toks[0]);
  }
  const hStr = collapseRadiusValues(hs);
  if (hStr === null) return '';
  if (hs.every((h, i) => h === vs[i])) return hStr;
  const vStr = collapseRadiusValues(vs);
  return vStr === null ? '' : `${hStr} / ${vStr}`;
}

// Value a genuine VStyleDeclaration proxy returns for a consumed property
// name, derived from the entries map: stored longhand (or ''), kebab
// reads canonicalize to the camel entry, overflow/borderRadius
// synthesized from their longhands when fully present.
function consumedReadValue(map, name) {
  const isRadiusLonghandSource = name === 'borderTopLeftRadius' || name === 'border-top-left-radius'
    || name === 'borderTopRightRadius' || name === 'border-top-right-radius'
    || name === 'borderBottomRightRadius' || name === 'border-bottom-right-radius'
    || name === 'borderBottomLeftRadius' || name === 'border-bottom-left-radius';
  if (!isRadiusLonghandSource && name !== 'borderRadius' && name !== 'border-radius') {
    if (name === 'overflow') {
      const ox = map.get('overflowX');
      const oy = map.get('overflowY');
      if (ox === undefined || oy === undefined) return '';
      return collapseRadiusValues([ox, oy]);
    }
    if (name.includes('-')) {
      // camelize: overflow-x -> overflowX, pointer-events -> pointerEvents,
      // z-index -> zIndex, transform-origin -> transformOrigin,
      // border-top-left-radius -> borderTopLeftRadius, ...
      const camel = name.replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
      const v = map.get(camel);
      return v === undefined ? '' : v;
    }
    const v = map.get(name);
    return v === undefined ? '' : v;
  }
  if (name === 'borderRadius' || name === 'border-radius') {
    return synthesizedBorderRadius(map);
  }
  // radius longhand or its kebab spelling -> the camel entry
  const camel = name.includes('-')
    ? name.replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase())
    : name;
  const v = map.get(camel);
  return v === undefined ? '' : v;
}

/**
 * M56 round2: VStyleDeclaration entries fast path for readStyleInfo.
 *
 * Why: `style` from air-vnode is a Proxy whose get trap canonicalizes the
 * property name, linearly scans `_entries`, and synthesizes shorthands on a
 * miss. A full readObjectStyleInfo pass therefore costs ~50us/node on empty
 * styles, dominating every hit test. The declaration's own `_entries` array
 * ([camelName, value, priority] triples) is directly readable through the
 * proxy (`_`-prefixed props bypass canonicalization), and — critically —
 * every value the legacy per-property reads would obtain from a genuine
 * VStyleDeclaration is either the stored entry string (exact for longhands)
 * or '' (declared-empty / shorthand-synthesis null). Overflow is the one
 * shorthand readObjectStyleInfo consumes, and VStyleDeclaration expands
 * `overflow` writes into overflowX/overflowY entries, so the legacy
 * camel->kebab->shorthand fallback chain collapses to the two longhand
 * entries with identical results (empty/missing entry = undeclared).
 *
 * Admission is deliberately narrow so foreign/hostile style objects keep
 * the legacy path exactly:
 * - brand: the object must be `instanceof VStyleDeclaration` (the genuine
 *   constructor imported from air-vnode/style.mjs; air-vnode has no
 *   air-input imports so there is no cycle). A foreign class that merely
 *   reuses the name `VStyleDeclaration` is rejected. `instanceof` alone is
 *   still forgeable via `Object.create(VStyleDeclaration.prototype)`, so
 *   admission additionally verifies EVERY property read the entries fast
 *   path (and its settled-transform/radius/flex consumers) relies on
 *   against the entries map — see CONSUMED_READS below. Assignment-based
 *   spoofs fail twice over: `length`/`cssText` are accessor-only on the
 *   prototype (plain assignment throws), and any other diverging own
 *   field mismatches a consumed read. A fully-behavior-equivalent foreign
 *   object (every consumed read agreeing with `_entries`) is
 *   indistinguishable from the genuine proxy by construction — and
 *   returning identical values to legacy reads is exactly what admission
 *   then guarantees, so the residue is behavioral equivalence, not a
 *   divergence. (A true private brand would require changing
 *   `src/air-vnode/style.mjs`, outside this mission's scope.)
 * - entries: `_entries` must be an array of triples with string name and
 *   value (empty/absent priority only), camel names must be unique (legacy
 *   proxy get returns the FIRST match; a duplicate would make entry-map
 *   lookup diverge), and the entries must not mention kebab keys or
 *   shorthand-only spellings the legacy chain could observe (overflow /
 *   pointer-events / z-index as entry names never occur in a genuine
 *   declaration, which stores camelCase longhands only — their presence
 *   means a hand-edited/forged _entries array, so fall back).
 * Any doubt -> null -> legacy path. Values are fed through the very same
 * classifiers as the legacy reads (visibilityStateOf, pointerEventsStateOf,
 * overflowValueClips, ...), so string semantics (trim/lowercase, numeric
 * parse, global keywords) are byte-identical by construction.
 */
function admitStyleEntries(style) {
  if (!style || typeof style !== 'object') return null;
  try {
    if (!(style instanceof VStyleDeclaration)) return null;
  } catch {
    return null;
  }
  let entries;
  try {
    entries = style._entries;
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  const n = entries.length;
  const map = new Map();
  const snapshot = new Array(n * 3);
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i];
    if (!Array.isArray(entry) || entry.length < 2) return null;
    const name = entry[0];
    const value = entry[1];
    if (typeof name !== 'string' || typeof value !== 'string') return null;
    const priority = entry[2] === undefined ? '' : entry[2];
    if (priority !== '') return null;
    if (name === 'overflow' || name === 'pointer-events' || name === 'z-index'
      || name.includes('-')) return null;
    if (map.has(name)) return null;
    map.set(name, value);
    const j = i * 3;
    snapshot[j] = name;
    snapshot[j + 1] = value;
    snapshot[j + 2] = priority;
  }
  // Genuine proxy get-trap brand checks (see admission docs above):
  // length/cssText shape, the '' undeclared sentinel, and EVERY consumed
  // property read compared against the entries-derived value. The
  // consumed set is exactly what readEntriesStyleInfo plus the settled
  // consumers (nodeOwnTransform transform/transformRef skip,
  // radiiForNode radius probe, isFlexGridContainerStyle display read)
  // would obtain from a genuine proxy:
  //   longhands          -> entry value, or '' when absent;
  //   kebab spellings    -> the same camel entry (proxy canonicalizes the
  //                         name, so 'z-index' reads the zIndex entry);
  //   pointerEvents      -> when the empty/missing camel falls back to
  //                         'pointer-events' in the legacy chain, both
  //                         reads are '' on a genuine proxy, so that
  //                         fallback stays a no-op — same for the
  //                         overflowX/overflowY kebab fallbacks;
  //   overflow shorthand -> synthesized from the longhands when both are
  //                         present ('x' or 'x y'), else '' (a genuine
  //                         declaration never stores an `overflow` entry;
  //                         collapseLonghandValues for 2 values);
  //   borderRadius       -> the four corner longhands collapsed per the
  //                         declaration's own synthesis (normalize each
  //                         corner to 1-2 tokens, `h / v` when the
  //                         horizontal/vertical quads differ), else '';
  //                         'radius' is NOT a shorthand longhand, so it
  //                         reads its own entry verbatim;
  //   isFlexItem/isGridItem -> stored strings ('true'), never boolean true,
  //                         so the legacy `=== true` flags are false for
  //                         every entry value map.get can return.
  // A hand-crafted object (e.g. Object.create(VStyleDeclaration.prototype)
  // with defineProperty own fields diverging on any consumed read) fails
  // closed to the legacy path; only a behaviorally equivalent object —
  // every consumed read equal to the entries-derived value — is admitted,
  // and that object's entries results equal its legacy results by
  // construction. All checks run once per admission (the settled cache
  // thereafter validates the content snapshot alone).
  try {
    if (style.length !== n) return null;
    if (typeof style.cssText !== 'string') return null;
    if (style.m56AdmitSentinel !== '') return null;
    for (const name of CONSUMED_STYLE_READS) {
      const expected = consumedReadValue(map, name);
      if (style[name] !== expected) return null;
    }
    // Nested boxExtras read (round 3): genuine declarations expose only
    // the stored-string boxExtras (or ''), whose transformOrigin is
    // unusable — require exactly that; a forged nested object with a
    // usable transformOrigin is rejected to the legacy path.
    const extras = style.boxExtras;
    if (extras && typeof extras === 'object'
      && isUsableTransformOriginValue(extras.transformOrigin)) return null;
  } catch {
    return null;
  }
  return { map, snapshot };
}

// M56 round2: per-declaration settled cache. Keyed by the style object
// (WeakMap) and validated against the content snapshot captured at
// admission (name/value/priority of EVERY entry, see entriesMatchSnapshot).
// Any mutation the genuine declaration supports invalidates the record on
// the next read: `_setProp` longhand updates replace `_entries[idx]` in
// place at any index (style.mjs:933), direct entry writes mutate
// `_entries[i]`, `removeProperty`/empty writes splice, and
// shorthand/cssText/delete/_replaceEntries swap the array — all of them
// change at least one snapshotted triple. That keeps the settled info/map
// byte-identical to the legacy proxy property reads at every call.
// Non-VStyleDeclaration styles never reach here (admission is
// `instanceof VStyleDeclaration` + proxy-shape checks), so plain-object and
// foreign styles always take the legacy path with exact getter semantics.
const styleInfoCache = new WeakMap();

function settledSnapshotMatches(style, snapshot) {
  let entries;
  try { entries = style._entries; } catch { return false; }
  return entriesMatchSnapshot(entries, snapshot);
}

function settledStyleInfo(style) {
  try {
    const hit = styleInfoCache.get(style);
    if (!hit || !hit.info) return null;
    if (!settledSnapshotMatches(style, hit.snapshot)) return null;
    return hit.info;
  } catch {
    return null;
  }
}

// Validated entries map for a settled VStyleDeclaration (same snapshot
// validation as settledStyleInfo, plus admission via admitStyleEntries on
// a cache miss). Returns null when the style is not a genuine
// VStyleDeclaration — callers then use the legacy property reads.
//
// CACHE COHERENCE (single writer): readStyleInfo is the ONLY caller that
// populates info; both helpers share ONE cache record per style object via
// cacheSettledRecord(), which preserves whichever of {info, map} was
// computed for the SAME snapshot content. A record whose declaration
// changed is never merged across: the new content gets exactly the newly
// computed piece, and the other piece is recomputed from the new content
// on its next use. Validation runs on every read, so an in-place mutation
// (including _setProp element replacement beyond the head of the array,
// and inner-entry writes) is detected and rebuilt instead of serving stale
// values.
function cacheSettledRecord(style, snapshot, patch) {
  try {
    const prev = styleInfoCache.get(style);
    const sameContent = prev !== undefined && snapshotsEqual(prev.snapshot, snapshot);
    styleInfoCache.set(style, {
      snapshot,
      info: patch.info !== undefined ? patch.info : (sameContent ? prev.info : null),
      map: patch.map !== undefined ? patch.map : (sameContent ? prev.map : null),
    });
  } catch { /* 缓存失败按无缓存处理 */ }
}

function settledEntriesMap(style) {
  if (!style || typeof style !== 'object') return null;
  try {
    const hit = styleInfoCache.get(style);
    if (hit && hit.map && settledSnapshotMatches(style, hit.snapshot)) return hit.map;
  } catch {
    return null;
  }
  const admitted = admitStyleEntries(style);
  if (!admitted) return null;
  cacheSettledRecord(style, admitted.snapshot, { map: admitted.map });
  return admitted.map;
}

function readEntriesStyleInfo(style, map) {
  const display = map.get('display');
  const displayNone = display !== undefined && isNoneTokenString(display);
  const displayContents = display !== undefined && isContentsTokenString(display);
  const displaySpecified = display !== undefined && display !== '';

  const visibility = map.get('visibility');
  const visibilityState = visibility === undefined ? null : visibilityStateOf(visibility);
  const visibilityHidden = visibilityState === 'hidden';

  const pointerEvents = map.get('pointerEvents');
  const pointerState = pointerEvents === undefined ? null : pointerEventsStateOf(pointerEvents);
  const pointerEventsNone = pointerState === 'none';

  const rawZ = map.get('zIndex');
  let zIndex = 0;
  if (rawZ !== undefined) {
    const text = rawZ.trim();
    if (text !== '' && text.toLowerCase() !== 'auto') {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) zIndex = Math.trunc(parsed);
    }
  }
  // Genuine VStyleDeclaration never stores isFlexItem/isGridItem entries
  // (unknown camel props ARE stored verbatim by the permissive writer,
  // actually — style.isFlexItem = true stores ['isFlexItem','true','']).
  // Number('true') is NaN, so entry values can never satisfy either flag;
  // the legacy `=== true` checks are false for every stored string.
  const positionRaw = map.get('position');
  const positionStr = positionRaw !== undefined ? lowerString(positionRaw) : null;
  const isFlexGridItem = typeof display === 'string'
    && FLEX_GRID_DISPLAYS.has(display.trim().toLowerCase());
  const effectiveZ = (positionStr === 'static' && !isFlexGridItem) ? 0 : zIndex;

  let opacityFormsContext = false;
  const rawOpacity = map.get('opacity');
  if (rawOpacity !== undefined && rawOpacity.trim() !== '') {
    const parsed = Number(rawOpacity.trim());
    if (Number.isFinite(parsed) && parsed < 1) opacityFormsContext = true;
  }

  let transformFormsContext = false;
  const rawTransform = map.get('transform');
  if (rawTransform !== undefined && rawTransform !== '') {
    if (!isNoneTokenString(rawTransform) && rawTransform.trim() !== '') {
      const m = normalizeTransformMatrixSafe(rawTransform);
      transformFormsContext = m ? !isIdentityNormalized(m) : true;
    }
  }
  let isolationFormsContext = false;
  const rawIsolation = map.get('isolation');
  if (rawIsolation !== undefined && rawIsolation.trim().toLowerCase() === 'isolate') {
    isolationFormsContext = true;
  }

  const stackingContext = effectiveZ !== 0 || opacityFormsContext || transformFormsContext || isolationFormsContext;
  const overflowClipX = overflowValueClips(map.get('overflowX'));
  const overflowClipY = overflowValueClips(map.get('overflowY'));
  const resolvedPositionStr = positionRaw !== undefined ? positionStringOf(positionRaw) : null;
  return defineStateAccessors({
    displayNone,
    visibilityHidden,
    pointerEventsNone,
    zIndex,
    effectiveZ,
    stackingContext,
  }, visibilityState, pointerState, overflowClipX, overflowClipY, resolvedPositionStr,
  displaySpecified, displayContents);
}

function readObjectStyleInfo(style) {
  const display = style.display;
  const displayNone = display === DISPLAY.NONE
    || (typeof display === 'string' && isNoneTokenString(display));
  const displayContents = display === DISPLAY.CONTENTS
    || isContentsTokenString(display);
  const displaySpecified = display !== undefined && display !== null && display !== '';

  const visibility = style.visibility;
  const visibilityState = visibilityStateOf(visibility);
  const visibilityHidden = visibilityState === 'hidden';

  let pointerEvents = style.pointerEvents;
  // VStyleDeclaration 对未声明属性返回 ''（非 undefined）：空/null 视为未声明，
  // 回退 kebab 键（与 overflowAxisClips 的空串回退同口径），否则类样式记录以
  // kebab `pointer-events: none` 声明时会因 camelCase 空读被误判为可命中。
  if (pointerEvents === undefined || pointerEvents === null || pointerEvents === '') {
    pointerEvents = style['pointer-events'];
  }
  const pointerState = pointerEventsStateOf(pointerEvents);
  const pointerEventsNone = pointerState === 'none';

  let rawZ = style.zIndex;
  if (rawZ === undefined) rawZ = style['z-index'];
  let zIndex = 0;
  if (typeof rawZ === 'number') {
    if (Number.isFinite(rawZ)) zIndex = Math.trunc(rawZ);
  } else if (typeof rawZ === 'string') {
    const text = rawZ.trim();
    if (text !== '' && text.toLowerCase() !== 'auto') {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) zIndex = Math.trunc(parsed);
    }
  }
  // 显式 static 时忽略 zIndex（CSS），flex/grid 项除外；缺 position 字段保持旧行为。
  const positionRaw = style.position !== undefined ? style.position : undefined;
  const positionStr = lowerString(positionRaw);
  // 仅字符串 display 命中 flex/grid 关键字（数值 DISPLAY 枚举在 plain-object
  // 路径上不计数，与基线 `FLEX_GRID_DISPLAYS.has(lowerString(display)||'')` 一致：
  // lowerString(数值) === null 故从不命中；数值枚举只在 StyleRecord 路径生效）。
  const isFlexGridItem = style.isFlexItem === true || style.isGridItem === true
    || (typeof display === 'string' && FLEX_GRID_DISPLAYS.has(display.trim().toLowerCase()));
  const effectiveZ = (positionStr === 'static' && !isFlexGridItem) ? 0 : zIndex;

  let opacityFormsContext = false;
  const rawOpacity = style.opacity;
  if (typeof rawOpacity === 'number' && Number.isFinite(rawOpacity) && rawOpacity < 1) opacityFormsContext = true;
  else if (typeof rawOpacity === 'string' && rawOpacity.trim() !== '') {
    const parsed = Number(rawOpacity.trim());
    if (Number.isFinite(parsed) && parsed < 1) opacityFormsContext = true;
  }

  let transformFormsContext = false;
  const rawTransform = style.transform;
  if (rawTransform !== undefined && rawTransform !== null && rawTransform !== '') {
    if (typeof rawTransform === 'string') {
      if (!isNoneTokenString(rawTransform) && rawTransform.trim() !== '') {
        const m = normalizeTransformMatrixSafe(rawTransform);
        transformFormsContext = m ? !isIdentityNormalized(m) : true;
      }
    } else if (Array.isArray(rawTransform) || ArrayBuffer.isView(rawTransform)) {
      const m = normalizeTransformMatrixSafe(rawTransform);
      transformFormsContext = m ? !isIdentityNormalized(m) : false;
    } else if (typeof rawTransform === 'object') {
      transformFormsContext = true;
    } else if (typeof rawTransform === 'number') {
      transformFormsContext = true;
    }
  }
  let isolationFormsContext = false;
  const rawIsolation = style.isolation;
  if (typeof rawIsolation === 'string' && rawIsolation.trim().toLowerCase() === 'isolate') {
    isolationFormsContext = true;
  }

  const stackingContext = effectiveZ !== 0 || opacityFormsContext || transformFormsContext || isolationFormsContext;
  const [overflowClipX, overflowClipY] = overflowClipsOf(style);
  const resolvedPositionStr = positionStringOf(positionRaw);
  return defineStateAccessors({
    displayNone,
    visibilityHidden,
    pointerEventsNone,
    zIndex,
    effectiveZ,
    stackingContext,
  }, visibilityState, pointerState, overflowClipX, overflowClipY, resolvedPositionStr,
  displaySpecified, displayContents);
}

function normalizeTransformMatrixSafe(value) {
  try {
    return normalizeTransformMatrix(value);
  } catch {
    return null;
  }
}

// 已归一化 6 元组（normalizeTransformMatrix 的输出恒为长度 6 的新鲜数组）：
// 直接逐元比较恒等，不再经 isIdentityTransform 重新归一化（读回失败与
// 非恒等同处理：归一化输出的分量恒为有限数，比较结果与原口径一致）。
function isIdentityNormalized(m) {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

/**
 * 从样式源读取命中相关字段：StyleRecord v2（128 字，含 ArrayBuffer/TypedArray 视图）
 * 与 CSS 风格对象（camelCase / kebab-case 键；数值枚举与字符串值均可）。空样式返回可见默认值。
 * 退役的 80 字 v1 StyleRecord 不再按 v1 槽位读取（S6-5d）：无法解码的 typed 行按空样式
 * 的可见默认值处理。`visibilityState`/`pointerState` 为三态：`'hidden'`/`'visible'` 与
 * `'none'`/`'auto'` 为显式声明值，`null` 表示未声明（须按祖先继承值判定，见 `hitTestDocument`）。
 * 扩展字段（`visibilityState`/`pointerState`/`overflowClipX`/`overflowClipY`/`positionStr`/
 * `displaySpecified`/`displayContents`）以非枚举访问器挂载，保持可枚举旧形状不变。
 * @param {any} style
 * @returns {{ displayNone: boolean, visibilityHidden: boolean, pointerEventsNone: boolean, visibilityState: string|null, pointerState: string|null, overflowClipX: boolean, overflowClipY: boolean, positionStr: string|null, displaySpecified: boolean, displayContents: boolean, zIndex: number, effectiveZ: number, stackingContext: boolean }}
 */
export function readStyleInfo(style) {
  if (!style || typeof style !== 'object') return EMPTY_STYLE_INFO;
  try {
    const settled = settledStyleInfo(style);
    if (settled) return settled;
    if (isStyleRecordLike(style)) return readRecordStyleInfo(style);
    let admitted = null;
    const cached = styleInfoCache.get(style);
    if (cached && cached.map && settledSnapshotMatches(style, cached.snapshot)) {
      admitted = { map: cached.map, snapshot: cached.snapshot };
    } else {
      admitted = admitStyleEntries(style);
    }
    if (admitted) {
      const info = readEntriesStyleInfo(style, admitted.map);
      cacheSettledRecord(style, admitted.snapshot, { info });
      return info;
    }
    return readObjectStyleInfo(style);
  } catch {
    return EMPTY_STYLE_INFO;
  }
}

/**
 * 默认样式源：优先节点 `styleRecord`（StyleRecord），其次行内 `style`（含 VStyleDeclaration）。
 * 文本节点无样式时返回 null，由命中测试回退到父元素样式（继承语义）。
 * @param {any} node
 */
export function defaultStyleOfNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.styleRecordV2 !== undefined && node.styleRecordV2 !== null) return node.styleRecordV2;
  if (node.styleRecord !== undefined && node.styleRecord !== null) return node.styleRecord;
  if (node.style && typeof node.style === 'object') return node.style;
  return null;
}

/**
 * 向布局提供者（函数 / {getRect} / {query} / {getBoundingClientRect} 对象）查询节点原始矩形。
 * 异常与空结果一律返回 null。
 * @param {any} provider
 * @param {object} node
 */
export function queryLayoutProvider(provider, node) {
  if (!provider || (typeof provider !== 'object' && typeof provider !== 'function')) return null;
  try {
    if (typeof provider === 'function') {
      const hit = provider(node);
      return hit && typeof hit === 'object' ? hit : null;
    }
    const getRect = safeGetProp(provider, 'getRect');
    const query = safeGetProp(provider, 'query');
    const getBoundingClientRect = safeGetProp(provider, 'getBoundingClientRect');
    const fn = typeof getRect === 'function' ? getRect
      : typeof query === 'function' ? query
        : typeof getBoundingClientRect === 'function' ? getBoundingClientRect
          : null;
    if (fn) {
      const hit = fn.call(provider, node);
      return hit && typeof hit === 'object' ? hit : null;
    }
    // 宿主 provider 直接暴露盒表（Map 或普通对象，按元素键 / nodeId 查表；
    // 与 air-vnode nodes.mjs 的 _layoutRect 表回退同口径）。
    const nid = safeGetProp(node, 'nodeId');
    for (const name of PROVIDER_TABLE_NAMES) {
      const table = safeGetProp(provider, name);
      if (!table || typeof table !== 'object') continue;
      const tableGet = safeGetProp(table, 'get');
      if (typeof tableGet === 'function') {
        let hit = tableGet.call(table, node);
        if ((hit === undefined || hit === null) && nid !== undefined) hit = tableGet.call(table, nid);
        if (hit && typeof hit === 'object') return hit;
      } else if (nid !== undefined) {
        let hit = safeGetProp(table, nid);
        if (hit === undefined || hit === null) hit = safeGetProp(table, String(nid));
        if (hit && typeof hit === 'object') return hit;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 默认布局读取：先节点自身的 `_layoutRect()`（保留 clipRect / w / h），其次 `getBoundingClientRect()`，
 * 最后回退到 `doc._layoutProvider`（函数或对象）。
 * @param {object} doc
 * @param {object} node
 */
export function defaultGetLayoutOf(doc, node) {
  if (!node || typeof node !== 'object') return null;
  const layoutRectsFn = safeGetProp(node, '_layoutRects');
  if (typeof layoutRectsFn === 'function') {
    try {
      const list = layoutRectsFn.call(node);
      if (Array.isArray(list) && list.length > 1) return list;
    } catch { /* 多矩形读取异常回退单矩形路径 */ }
  }
  const layoutRectFn = safeGetProp(node, '_layoutRect');
  if (typeof layoutRectFn === 'function') {
    try {
      const raw = layoutRectFn.call(node);
      if (raw && typeof raw === 'object') return raw;
    } catch { /* 布局提供者异常按无矩形处理 */ }
  }
  const provider = doc && typeof doc === 'object' ? safeGetProp(doc, '_layoutProvider') : undefined;
  const boundingFn = safeGetProp(node, 'getBoundingClientRect');
  if (typeof boundingFn === 'function') {
    try {
      const raw = boundingFn.call(node);
      // 零面积盒（桩/零矩形）不当作节点真实几何：穿透到 doc._layoutProvider 继续查找；
      // 已归一化为空盒且无 provider 时仍返回该空格盒，保持既有「无几何→永不命中」结果。
      if (raw && typeof raw === 'object') {
        const probe = normalizeLayoutBox(raw);
        if (probe && probe.width === 0 && probe.height === 0 && provider) {
          const provided = queryLayoutProvider(provider, node);
          if (provided) return provided;
        }
        return raw;
      }
    } catch { /* 忽略 */ }
  }
  if (provider) return queryLayoutProvider(provider, node);
  return null;
}

function lowerTagString(t) {
  for (let i = 0; i < t.length; i += 1) {
    const c = t.charCodeAt(i);
    if (c >= 65 && c <= 90) return t.toLowerCase();
  }
  return t;
}

function tagLowerOf(node) {
  let t;
  try { t = node._tagLower; } catch { t = undefined; }
  if (typeof t === 'string' && t !== '') return lowerTagString(t);
  let tn;
  try { tn = node.tagName; } catch { tn = undefined; }
  if (typeof tn !== 'string' || tn === '') {
    try { tn = node.nodeName; } catch { tn = undefined; }
  }
  return typeof tn === 'string' ? tn.toLowerCase() : '';
}

// `[hidden]` 属性（无显式 display 时）与 `input[type=hidden]` 剪枝。
// 各来源独立 try/catch 隔离敌对 getter；`_attrs` 表与 hasAttribute 双路都查。
function isHiddenNode(node, tag) {
  try {
    if (node._hidden === true) return true;
  } catch { /* 敌对 getter 降级 */ }
  let attrs;
  try { attrs = node._attrs; } catch { attrs = undefined; }
  let attrsHas = false;
  if (attrs && typeof attrs === 'object') {
    try {
      const has = attrs.has;
      if (typeof has === 'function') {
        attrsHas = true;
        if (attrs.has('hidden')) return true;
      }
    } catch { /* 同上 */ }
  }
  if (!attrsHas) {
    try {
      if (typeof node.hasAttribute === 'function' && node.hasAttribute('hidden')) return true;
    } catch { /* 同上 */ }
  }
  if (tag === 'input') {
    try {
      const getter = attrs && typeof attrs === 'object' ? attrs.get : undefined;
      const type = typeof getter === 'function' ? attrs.get('type') : undefined;
      if (typeof type === 'string' && type.trim().toLowerCase() === 'hidden') return true;
    } catch { /* 同上 */ }
  }
  return false;
}

function rootNodesOf(doc) {
  if (isElementNode(doc)) return [doc];
  const children = safeGetProp(doc, 'childNodes');
  if (Array.isArray(children) && children.length > 0) return children;
  const de = safeGetProp(doc, 'documentElement');
  if (de && typeof de === 'object') return [de];
  const body = safeGetProp(doc, 'body');
  if (body && typeof body === 'object') return [body];
  return null;
}

function finiteViewportNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 读取文档视口尺寸（CSS px）：候选依次为 `_viewport` / `viewport` /
 * `defaultView`（含 `{width,height}` 与 `{innerWidth,innerHeight}` 形态）。
 * 任一候选同时给出有限的宽与高时采用；都没有时返回 null（不做视口界限裁剪）。
 * 敌对 getter 逐候选降级，绝不抛错穿透。
 * @param {any} doc
 * @returns {{ width: number, height: number }|null}
 */
export function readViewportSize(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const candidates = [];
  candidates.push(safeGetProp(doc, '_viewport'));
  candidates.push(safeGetProp(doc, 'viewport'));
  candidates.push(safeGetProp(doc, 'defaultView'));
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    let w = finiteViewportNumber(safeGetProp(cand, 'width'));
    if (w === null) w = finiteViewportNumber(safeGetProp(cand, 'innerWidth'));
    let h = finiteViewportNumber(safeGetProp(cand, 'height'));
    if (h === null) h = finiteViewportNumber(safeGetProp(cand, 'innerHeight'));
    if (w !== null && h !== null && w >= 0 && h >= 0) return { width: w, height: h };
  }
  return null;
}

function boxTransformOptions(box) {
  if (!box || typeof box !== 'object') return {};
  return {
    percentBaseWidth: safeGetProp(box, 'width'),
    percentBaseHeight: safeGetProp(box, 'height'),
  };
}

/**
 * 解析命中测试用 CSS transform 值（字符串、矩阵数组/对象或 `{matrix,pctW,pctH}` 记录）
 * 为局部 6 元矩阵；与 `air-input` 的 `normalizeTransformMatrix` 共用同一规范解析器。
 * @param {any} raw
 * @param {{ width?: number, height?: number }} [box]
 * @returns {number[]|null}
 */
export function parseHitTestTransformMatrix(raw, box) {
  return normalizeTransformMatrix(raw, boxTransformOptions(box));
}

function boxExtrasOriginOf(extras) {
  if (!extras || typeof extras !== 'object') return undefined;
  try {
    if (extras.transformOrigin !== undefined && extras.transformOrigin !== null) return extras.transformOrigin;
  } catch { /* 旁路记录异常按无原点处理 */ }
  return undefined;
}

function isElementNode(node) {
  return !!node && typeof node === 'object' && safeGetProp(node, 'nodeType') === 1;
}

// StyleRecord v2 side tables (ref words 108..119) are resolved first: they are
// what a 128-word row addresses. Legacy transform side tables stay as the
// fallback for plain style objects' numeric handles.
function resolveV2SideTablesFrom(input, doc) {
  let tables = null;
  try {
    if (input && typeof input.getStyleRecordV2SideTables === 'function') {
      tables = input.getStyleRecordV2SideTables();
    } else if (input && typeof input.styleRecordV2SideTables === 'function') {
      tables = input.styleRecordV2SideTables();
    } else if (input && input.styleRecordV2SideTables !== undefined) {
      tables = input.styleRecordV2SideTables;
    }
  } catch {
    tables = null;
  }
  if (!tables || typeof tables !== 'object') tables = null;
  if (!tables) {
    try {
      const attached = safeGetProp(doc, '_styleRecordV2SideTables');
      if (typeof attached === 'function') {
        const got = attached();
        if (got && typeof got === 'object') tables = got;
      } else if (attached && typeof attached === 'object') {
        tables = attached;
      }
    } catch {
      tables = null;
    }
  }
  return tables;
}

function resolveSideTablesFrom(input, doc) {
  let sideTables = null;
  try {
    if (input && typeof input.getSideTables === 'function') sideTables = input.getSideTables();
    else if (input && typeof input.sideTables === 'function') sideTables = input.sideTables();
    else if (input && input.sideTables !== undefined) sideTables = input.sideTables;
  } catch {
    sideTables = null;
  }
  if (!sideTables || typeof sideTables !== 'object') sideTables = null;
  if (!sideTables) {
    // 文档级侧表回退（附加式）：宿主/样式解析器可把当前 transform 侧表挂到 doc 上，
    // 免得每帧重新构造桥选项。仅在入参未提供侧表时生效，不改变既有显式侧表优先级。
    // 入参显式传 null（或 getter 返回 null）同样走此处回退，语义为「无覆盖」，
    // 不表示禁用侧表；需要完全禁用时请提交显式恒等侧表。函数形态与桥一致，
    // 调用异常时按无侧表隔离处理。
    try {
      const attached = safeGetProp(doc, '_transformSideTables');
      if (typeof attached === 'function') {
        const tables = attached();
        if (tables && typeof tables === 'object') sideTables = tables;
      } else if (attached && typeof attached === 'object') {
        sideTables = attached;
      }
    } catch {
      sideTables = null;
    }
  }
  return sideTables;
}

/**
 * 唯一规范命中遍历：收集（或择优）点 (x, y) 处可命中的元素。
 * `collectAll` 为真时把每个命中候选（含文本命中的父元素）压入 `state.candidates`；
 * 始终维护层叠键最大的 `state.best`（同键按前序树序后者胜）。
 * @param {object} doc
 * @param {number} x
 * @param {number} y
 * @param {{ getLayoutOf?: Function, styleOf?: Function, boxExtrasOf?: Function, getBoxExtras?: Function, sideTables?: object|null, collectAll?: boolean }} options
 */
function runHitTest(doc, x, y, options) {
  const useDefaultLayout = typeof options.getLayoutOf !== 'function';
  const layoutFn = useDefaultLayout
    ? (node) => defaultGetLayoutOf(doc, node)
    : options.getLayoutOf;
  const styleFn = typeof options.styleOf === 'function' ? options.styleOf : defaultStyleOfNode;
  const boxExtrasFn = typeof options.boxExtrasOf === 'function'
    ? options.boxExtrasOf
    : (typeof options.getBoxExtras === 'function' ? options.getBoxExtras : null);
  const sideTables = options.sideTables && typeof options.sideTables === 'object'
    ? options.sideTables
    : null;
  const v2SideTables = options.v2SideTables && typeof options.v2SideTables === 'object'
    ? options.v2SideTables
    : null;
  const collectAll = options.collectAll === true;

  function safeStyle(node) {
    try {
      return styleFn(node);
    } catch {
      return null;
    }
  }

  let lastRawFirst = null;
  function readBoxesAndRaw(node) {
    let raw;
    try {
      raw = layoutFn(node);
    } catch {
      lastRawFirst = null;
      return null;
    }
    try {
      return boxesFromRaw(raw);
    } catch {
      lastRawFirst = null;
      return null;
    }
  }

  function safeBoxExtras(node) {
    if (!boxExtrasFn) return null;
    try {
      const extras = boxExtrasFn(node);
      return extras && typeof extras === 'object' ? extras : null;
    } catch {
      return null;
    }
  }

  // 把 layoutFn 返回值归一化为 boxes 列表，并返回原始首记录（携带 transform / localMatrix 等字段）。
  function boxesFromRaw(raw) {
    lastRawFirst = null;
    if (!raw || typeof raw !== 'object') return null;
    const isList = Array.isArray(raw)
      || (typeof raw.length === 'number' && typeof raw.width !== 'number' && typeof raw.w !== 'number');
    if (!isList) {
      const single = normalizeLayoutBox(raw);
      lastRawFirst = raw;
      return single ? [single] : null;
    }
    const boxes = [];
    let rawFirst = null;
    const seen = new Set();
    const limit = Math.min(raw.length, MAX_BOXES);
    for (let i = 0; i < limit; i += 1) {
      let item;
      try {
        item = raw[i];
        if ((item === undefined || item === null) && typeof raw.item === 'function') item = raw.item(i);
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      if (rawFirst === null) rawFirst = item;
      if (seen.has(item)) continue;
      seen.add(item);
      const box = normalizeLayoutBox(item);
      if (box) boxes.push(box);
    }
    if (boxes.length === 0) return null;
    const first = boxes[0];
    for (let i = 1; i < boxes.length; i += 1) {
      if (!first.clipRect && boxes[i].clipRect) {
        first.clipRect = boxes[i].clipRect;
        break;
      }
    }
    lastRawFirst = rawFirst;
    return boxes;
  }

  function originFieldOf(src) {
    if (!src || typeof src !== 'object') return undefined;
    try {
      const a = src.transformOrigin;
      if (a !== undefined && a !== null && a !== '') return a;
      const b = src['transform-origin'];
      if (b !== undefined && b !== null && b !== '') return b;
      const c = src.origin;
      if (c !== undefined && c !== null && c !== '') return c;
    } catch { /* hostile getter ignored */ }
    return undefined;
  }

  // 解析节点自身变换：返回 { matrix, inverse, origin, composesChildren } 或 null。
  // `localMatrix` 是场景图局部矩阵（沿祖先链按 parentLocal ∘ ownLocal 累乘，`composesChildren: true`）；
  // 其余 transform/matrix/style.transform 保持每节点独立矩阵语义（`composesChildren: false`）。
  function nodeOwnTransform(node, rawFirst, rawStyle, box, extras, baseCtxLocal) {
    if (!box) return null;
    let srcV = null;
    let srcLM = false;
    let haveSrc = false;
    try {
      if (rawFirst && typeof rawFirst === 'object') {
        if (rawFirst.localMatrix != null) { srcV = rawFirst.localMatrix; srcLM = true; haveSrc = true; }
        else if (rawFirst.transform != null && rawFirst.transform !== '' && rawFirst.transform !== 'none') { srcV = rawFirst.transform; haveSrc = true; }
        else if (rawFirst.matrix != null) { srcV = rawFirst.matrix; haveSrc = true; }
      }
    } catch { /* hostile getter ignored */ }
    if (!haveSrc) {
      try {
        if (node && typeof node === 'object') {
          if (node.localMatrix != null) { srcV = node.localMatrix; srcLM = true; haveSrc = true; }
          else if (node.transform != null && node.transform !== '' && node.transform !== 'none') { srcV = node.transform; haveSrc = true; }
          else if (node.matrix != null) { srcV = node.matrix; haveSrc = true; }
        }
      } catch { /* hostile getter ignored */ }
    }
    if (!haveSrc && extras && typeof extras === 'object') {
      try {
        if (extras.localMatrix != null) { srcV = extras.localMatrix; srcLM = true; haveSrc = true; }
        else if (extras.transform != null && extras.transform !== '' && extras.transform !== 'none') { srcV = extras.transform; haveSrc = true; }
        else if (extras.matrix != null) { srcV = extras.matrix; haveSrc = true; }
      } catch { /* hostile getter ignored */ }
    }
    if (haveSrc) {
      try {
        const m = normalizeTransformMatrix(srcV, { boxWidth: box.width, boxHeight: box.height });
        if (m && !isIdentityTransform(m)) {
          if (srcLM) {
            return { matrix: m, inverse: inverseTransform(m), origin: null, composesChildren: true };
          }
          const extrasOrigin = extras ? boxExtrasOriginOf(extras) : undefined;
          const originRaw = originFieldOf(rawFirst) ?? originFieldOf(node)
            ?? (extrasOrigin !== undefined ? extrasOrigin : originFieldOf(rawStyle));
          const origin = resolveTransformOrigin(originRaw, box);
          const matrix = composeTransformMatrix(m, origin, box);
          if (matrix) return { matrix, inverse: inverseTransform(matrix), origin, composesChildren: false };
        }
      } catch { /* fall through to style transform */ }
    }
    if (baseCtxLocal && !rawStyle) return null;
    let info;
    try {
      // M56 round2: settled VStyleDeclaration with no transform /
      // transformRef entries — readStyleTransform would read both as ''
      // (undeclared sentinel) and return null after two proxy round-trips
      // plus a normalize('') attempt. The entries answer is identical:
      // missing entry === '' === absent for both fields (see
      // readCssStyleTransform '' handling). Only taken when the
      // declaration is genuinely settled (validated entries snapshot).
      const settledMap = settledEntriesMap(rawStyle);
      if (settledMap && !settledMap.has('transform') && !settledMap.has('transformRef')) {
        return null;
      }
      const transformTables = isStyleRecordLike(rawStyle) && v2SideTables
        ? v2SideTables
        : sideTables;
      info = readStyleTransform(rawStyle, transformTables, { boxWidth: box.width, boxHeight: box.height });
    } catch {
      return null;
    }
    if (!info || isIdentityTransform(info.matrix)) return null;
    try {
      const extrasOrigin = extras ? boxExtrasOriginOf(extras) : undefined;
      const originRaw = info.origin !== undefined && info.origin !== null
        ? info.origin
        : (extrasOrigin !== undefined && extrasOrigin !== null
          ? extrasOrigin
          : (originFieldOf(rawFirst) ?? originFieldOf(node)));
      const origin = resolveTransformOrigin(originRaw, box);
      const matrix = composeTransformMatrix(info.matrix, origin, box);
      if (!matrix) return null;
      return { matrix, inverse: inverseTransform(matrix), origin, composesChildren: false };
    } catch {
      return null;
    }
  }

  function localComposeOf(ctxLocal, ownTransform) {
    if (!ctxLocal) return ownTransform || null;
    if (!ownTransform) return ctxLocal;
    const matrix = multiplyTransforms(ctxLocal.matrix, ownTransform.matrix);
    if (!matrix) return { matrix: null, inverse: null };
    return { matrix, inverse: inverseTransform(matrix) };
  }

  function localMatrixForChildren(ctxLocal, ownTransform) {
    if (!ownTransform || !ownTransform.composesChildren) return ctxLocal;
    const matrix = ctxLocal ? multiplyTransforms(ctxLocal.matrix, ownTransform.matrix) : ownTransform.matrix;
    if (!matrix) return ctxLocal;
    return { matrix, inverse: inverseTransform(matrix) };
  }

  function pointInBox(box, transform, radii) {
    let px = x;
    let py = y;
    if (transform) {
      const inv = transform.inverse;
      if (!inv) return false;
      px = inv[0] * x + inv[2] * y + inv[4];
      py = inv[1] * x + inv[3] * y + inv[5];
      if (px < box.x || px >= box.x + box.width || py < box.y || py >= box.y + box.height) return false;
      if (!radii) return true;
      return roundedLocalContains(box, radii, px, py);
    }
    if (px < box.x || px >= box.x + box.width || py < box.y || py >= box.y + box.height) return false;
    return radii ? roundedLocalContains(box, radii, px, py) : true;
  }

  function pointInBoxes(boxes, transform, radii) {
    if (!boxes) return false;
    for (let i = 0; i < boxes.length; i += 1) {
      if (pointInBox(boxes[i], transform, radii)) return true;
    }
    return false;
  }

  // M56 round2: each candidate field is read ONCE into a local (the legacy
  // form re-read it up to 3x per field: `!= null && !== '' && !== '0px'`).
  // On getter-backed styles (VStyleDeclaration proxy) each read pays the
  // canonicalization trap; values and short-circuit order are unchanged.
  function radiusLonghandOf(src) {
    const tl = src.borderTopLeftRadius;
    if (tl != null && tl !== '' && tl !== '0px' && tl !== 0) return true;
    const tlk = src['border-top-left-radius'];
    if (tlk != null && tlk !== '') return true;
    const tr = src.borderTopRightRadius;
    if (tr != null && tr !== '' && tr !== '0px') return true;
    const br = src.borderBottomRightRadius;
    if (br != null && br !== '' && br !== '0px') return true;
    const bl = src.borderBottomLeftRadius;
    if (bl != null && bl !== '' && bl !== '0px') return true;
    return false;
  }

  function radiusShorthandOf(src) {
    const a = src.borderRadius;
    if (a != null && a !== '' && a !== 0) return true;
    const b = src['border-radius'];
    if (b != null && b !== '' && b !== 0) return true;
    const c = src.radius;
    return c != null && c !== '' && c !== 0;
  }

  function radiiForNode(rawStyle, extras, rawFirst, box) {
    if (!box || !(box.width > 0) || !(box.height > 0)) return null;
    // 单次 try 内直接读取候选字段，无圆角声明时零额外分配立即返回。
    // M56 round2: settled VStyleDeclaration with ZERO radius entries
    // (borderRadius / border-radius / radius / four longhands) cannot
    // have radii — the legacy probe would read every candidate through
    // the proxy (each '' = undeclared) and conclude the same. Skipping
    // the probe on the settled path is the single largest remaining
    // per-visit cost on vnode-styled trees (1200-sibling guard).
    let hasRadius = false;
    let radiusSource = null;
    try {
      if (rawStyle && typeof rawStyle === 'object') {
        const settled = settledEntriesMap(rawStyle);
        if (settled
          && !settled.has('borderRadius') && !settled.has('border-radius') && !settled.has('radius')
          && !settled.has('borderTopLeftRadius') && !settled.has('border-top-left-radius')
          && !settled.has('borderTopRightRadius') && !settled.has('border-top-right-radius')
          && !settled.has('borderBottomRightRadius') && !settled.has('border-bottom-right-radius')
          && !settled.has('borderBottomLeftRadius') && !settled.has('border-bottom-left-radius')) {
          // No radius declared on the style; extras/rawFirst may still
          // supply one — fall through to their probes below.
        } else if (radiusShorthandOf(rawStyle)) hasRadius = true;
        else if (radiusLonghandOf(rawStyle)) radiusSource = rawStyle;
      }
      if (!hasRadius && !radiusSource && extras && typeof extras === 'object') {
        if (radiusShorthandOf(extras)) hasRadius = true;
        else if (radiusLonghandOf(extras)) radiusSource = extras;
      }
      if (!hasRadius && !radiusSource && rawFirst && typeof rawFirst === 'object') {
        if (radiusShorthandOf(rawFirst)) hasRadius = true;
        else if (radiusLonghandOf(rawFirst)) radiusSource = rawFirst;
      }
    } catch {
      return null;
    }
    if (!hasRadius && !radiusSource) return null;
    const base = borderRadiiOf(rawStyle, extras, box);
    if (base) return base;
    if (radiusSource && radiusSource !== rawStyle && radiusSource !== extras) {
      return borderRadiiOf(null, radiusSource, box);
    }
    return null;
  }

  function clipBoxOf(rect, transform) {
    if (!transform) return rect;
    return transformRectAabb(rect, transform.matrix);
  }

  const state = { best: null, candidates: collectAll ? [] : null, visited: 0, order: 0, onPath: new Set() };
  function consider(target, key, order) {
    if (!target || typeof target !== 'object') return;
    if (state.candidates) state.candidates.push({ target, key, order });
    if (!state.best) {
      state.best = { target, key, order };
      return;
    }
    const cmp = compareStackKeys(key, state.best.key);
    if (cmp > 0 || (cmp === 0 && order > state.best.order)) {
      state.best = { target, key, order };
    }
  }

  function snapshotChildNodes(node) {
    let children;
    try {
      children = node.childNodes;
    } catch {
      return null;
    }
    if (!Array.isArray(children)) return null;
    // 快照：遍历期间的 mutation（自适应布局回写/敌对 getter）不得改变本轮已开始的
    // 子节点迭代；兄弟广度不设上限（总量由 MAX_VISITED 预算兜底）。
    try {
      const len = children.length;
      if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return null;
      const n = Math.floor(len);
      if (n === 0) return null;
      const snapshot = new Array(n);
      let count = 0;
      for (let i = 0; i < n; i += 1) {
        try {
          const child = children[i];
          if (child !== null && child !== undefined && typeof child === 'object') {
            snapshot[count] = child;
            count += 1;
          }
        } catch { /* 稀疏/敌对索引跳过该槽 */ }
      }
      snapshot.length = count;
      return count > 0 ? snapshot : null;
    } catch {
      return null;
    }
  }

  function visitChildren(node, ctx, depth, inheritedClip, overflowClip, cbOverflowClip) {
    const snapshot = snapshotChildNodes(node);
    if (!snapshot) return;
    if (state.onPath.has(node)) return;
    state.onPath.add(node);
    try {
      for (let i = 0; i < snapshot.length; i += 1) {
        visit(snapshot[i], ctx, depth + 1, inheritedClip, overflowClip, cbOverflowClip);
      }
    } finally {
      state.onPath.delete(node);
    }
  }

  function visit(node, ctx, depth, inheritedClip, overflowClip, cbOverflowClip) {
    if (!node || typeof node !== 'object') return;
    if (depth > MAX_CHAIN_DEPTH) return;
    state.visited += 1;
    if (state.visited > MAX_VISITED) return;
    // 环防护仅用 onPath（祖先链）：自引用/互引在回到祖先时断环，不靠 MAX_VISITED 空转。
    // 只有递归下行的节点进入 onPath（见 child 循环 / visitChildren），叶子零集合开销；
    // 共享节点（同一节点挂在多个父下）按每个父上下文重新判定，最终按元素去重。
    if (state.onPath.has(node)) return;
    visitNode(node, ctx, depth, inheritedClip, overflowClip, cbOverflowClip);
  }

  function visitNode(node, ctx, depth, inheritedClip, overflowClip, cbOverflowClip) {
    let nt;
    try { nt = node.nodeType; } catch { nt = undefined; }
    if (nt === 9 || nt === 11) {
      visitChildren(node, ctx, depth, inheritedClip, overflowClip, cbOverflowClip);
      return;
    }
    if (nt === 8) return;
    const localChain = ctx.ctxLocal || null;
    if (nt === 1) {
      const tag = tagLowerOf(node);
      if (tag === 'template') return;
      const rawStyle = safeStyle(node);
      const info = readStyleInfo(rawStyle);
      if (info.displayNone) return;
      const displaySpecified = info.displaySpecified === true;
      if (!displaySpecified && isHiddenNode(node, tag)) return;
      if (info.displayContents === true) {
        visitChildren(node, ctx, depth, inheritedClip, overflowClip, cbOverflowClip);
        return;
      }
      if (NEVER_RENDERED_TAGS.has(tag)) return;
      state.order += 1;
      const myOrder = state.order;
      // 父级 flex/grid 解析：ctx.parentIsFlexGrid 为真时 static 项 zIndex 生效（CSS），
      // 仅补回被单样本 readStyleInfo 判零的项，不改其余语义。
      const effectiveZ = info.effectiveZ || resolveEffectiveZ(rawStyle, info, ctx.parentIsFlexGrid === true);
      const formsContext = info.stackingContext || effectiveZ !== 0;
      let key;
      let childBaseKey;
      if (formsContext) {
        const layer = effectiveZ < 0 ? 0 : effectiveZ > 0 ? 2 : 1;
        key = ctx.baseKey.concat([layer, effectiveZ, myOrder]);
        childBaseKey = key;
      } else {
        key = ctx.baseKey.concat([1, 0, myOrder]);
        childBaseKey = ctx.baseKey;
      }
      const boxes = readBoxesAndRaw(node);
      const rawFirst = lastRawFirst;
      const box = boxes ? boxes[0] : null;
      const extras = boxExtrasFn ? safeBoxExtras(node) : null;
      const ownTransform = nodeOwnTransform(node, rawFirst, rawStyle, box, extras, localChain);
      const transform = ownTransform ? localComposeOf(localChain, ownTransform) : (localChain || null);
      let clip = inheritedClip;
      if (box && box.clipRect) {
        const ownClip = clipBoxOf(box.clipRect, transform);
        if (!ownClip) return;
        clip = clip ? intersectRects(clip, ownClip) : ownClip;
        if (!clip || !clipContainsPoint(clip, x, y)) return;
      }

      // 祖先 overflow 裁剪逃逸：fixed 后代在无变换祖先时逃逸（与 air-vnode 同口径）；
      // absolute 后代在包含块（最近定位祖先）位于裁剪祖先之外时逃逸（CSS 规则），
      // 无定位祖先时含块为初始含块（视口），同样逃逸。
      const ownPositionStr = resolvePositionStr(info);
      const ownOverflowClips = resolveOverflowClips(info);
      let inheritedOverflow = overflowClip || null;
      if (ownPositionStr === 'absolute') {
        inheritedOverflow = cbOverflowClip || null;
      } else if (ownPositionStr === 'fixed' && !ctx.hasTransformedAncestor) {
        inheritedOverflow = null;
      }

      const effVisibility = resolveVisibilityState(info) || ctx.effVisibility || 'visible';
      const effPointer = resolvePointerState(info) || ctx.effPointer || 'auto';
      if (boxes && effVisibility !== 'hidden' && effPointer !== 'none'
        && (!inheritedOverflow || clipContainsPoint(inheritedOverflow, x, y))
        && pointInBoxes(boxes, transform, radiiForNode(rawStyle, extras, rawFirst, box))) {
        consider(node, key, myOrder);
      }

      const children = snapshotChildNodes(node);
      if (!children) return;
      const clipX = ownOverflowClips.overflowClipX;
      const clipY = ownOverflowClips.overflowClipY;
      let childOverflow = inheritedOverflow;
      const isPositioned = isPositionedStr(ownPositionStr);
      const resetCb = isPositioned ? inheritedOverflow : (cbOverflowClip || null);
      let childCbOverflow = resetCb;
      if ((clipX || clipY) && box) {
        // 同一祖先矩形只变换一次：childOverflow 与（定位时的）childCbOverflow 共用。
        const ancRect = transform ? transformRectAabb(box, transform.matrix) : box;
        if (ancRect) {
          childOverflow = axisClipIntersect(inheritedOverflow, ancRect, clipX, clipY);
          if (isPositioned) {
            childCbOverflow = axisClipIntersect(resetCb, ancRect, clipX, clipY);
          }
        }
      }
      const cbOutside = isPositioned ? false : ctx.containingBlockOutside;
      const childLocalChain = ownTransform && ownTransform.composesChildren ? localMatrixForChildren(localChain, ownTransform) : localChain;
      const textFrameTransform = ownTransform && !ownTransform.composesChildren ? transform : childLocalChain;
      const childCtx = {
        baseKey: childBaseKey,
        parentKey: key,
        parentOrder: myOrder,
        info,
        effVisibility,
        effPointer,
        containingBlockOutside: cbOutside,
        hasTransformedAncestor: ctx.hasTransformedAncestor === true || !!ownTransform || !!localChain,
        parentElement: node,
        parentRawStyle: rawStyle,
        parentTransform: textFrameTransform,
        ctxLocal: childLocalChain,
        parentIsFlexGrid: isFlexGridContainerStyle(rawStyle),
      };
      if (state.onPath.has(node)) return;
      state.onPath.add(node);
      try {
        for (let i = 0; i < children.length; i += 1) {
          visit(children[i], childCtx, depth + 1, clip, childOverflow, childCbOverflow);
        }
      } finally {
        state.onPath.delete(node);
      }
      return;
    }
    if (nt === 3) {
      const ownStyle = safeStyle(node);
      const info = ownStyle ? readStyleInfo(ownStyle) : null;
      if (info && info.displayNone) return;
      const boxes = readBoxesAndRaw(node);
      const rawFirst = lastRawFirst;
      const box = boxes ? boxes[0] : null;
      if (!box) return;
      // 文本沿用父元素/祖先 localMatrix 链；仅当文本自带独立样式对象时解析其自身 transform。
      const ownTransform = ownStyle && ownStyle !== ctx.parentRawStyle
        ? nodeOwnTransform(node, rawFirst, ownStyle, box, null)
        : null;
      const transform = ownTransform
        ? localComposeOf(localChain, ownTransform)
        : (localChain || ctx.parentTransform || null);
      if (box.clipRect) {
        const ownClip = clipBoxOf(box.clipRect, transform);
        if (!ownClip) return;
        const clip = inheritedClip ? intersectRects(inheritedClip, ownClip) : ownClip;
        if (!clip || !clipContainsPoint(clip, x, y)) return;
      }
      if (!pointInBoxes(boxes, transform, radiiForNode(ownStyle, null, rawFirst, box))) return;
      const effVis = (info && resolveVisibilityState(info)) || ctx.effVisibility || 'visible';
      if (effVis === 'hidden') return;
      const effPointer = (info && resolvePointerState(info)) || ctx.effPointer || 'auto';
      if (effPointer === 'none') return;
      if (overflowClip && !clipContainsPoint(overflowClip, x, y)) return;
      if (!ctx.parentElement) return;
      consider(ctx.parentElement, ctx.parentKey, ctx.parentOrder);
    }
  }

  const rootCtx = {
    baseKey: [],
    parentKey: [],
    parentOrder: 0,
    info: EMPTY_STYLE_INFO,
    effVisibility: 'visible',
    effPointer: 'auto',
    containingBlockOutside: true,
    hasTransformedAncestor: false,
    parentElement: null,
    parentRawStyle: null,
    parentTransform: null,
    ctxLocal: null,
    parentIsFlexGrid: false,
  };
  const roots = rootNodesOf(doc);
  if (roots) {
    const list = roots.slice();
    for (let i = 0; i < list.length; i += 1) visit(list[i], rootCtx, 0, null, null, null);
  }
  return state;
}

/**
 * 对虚拟文档执行命中测试。
 * @param {{
 *   doc: object,
 *   x: number,
 *   y: number,
 *   getLayoutOf?: (node: object) => any,
 *   styleOf?: (node: object) => any,
 *   boxExtrasOf?: (node: object) => any,
 *   getBoxExtras?: (node: object) => any,
 *   sideTables?: object | (() => object),
 *   getSideTables?: () => object,
 * }} input `sideTables`/`getSideTables` 提供 transform 句柄侧表（`transform` / `transforms`）；
 * `boxExtrasOf`/`getBoxExtras` 提供含 `transformOrigin` 的旁路记录（次于样式内联原点）。
 * @returns {{ target: object, path: object[] }|null} `path` 为 `[documentElement..., target]` 元素链
 */
export function hitTestDocument(input) {
  if (!input || typeof input !== 'object') return null;
  const doc = input.doc || input.rootDocument || input.root || null;
  if (!doc || typeof doc !== 'object') return null;
  const x = input.x;
  const y = input.y;
  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;

  let state;
  try {
    state = runHitTest(doc, x, y, {
      getLayoutOf: input.getLayoutOf,
      styleOf: input.styleOf,
      boxExtrasOf: input.boxExtrasOf,
      getBoxExtras: input.getBoxExtras,
      sideTables: resolveSideTablesFrom(input, doc),
      v2SideTables: resolveV2SideTablesFrom(input, doc),
      collectAll: false,
    });
  } catch {
    return null;
  }
  if (!state.best) return null;
  const target = state.best.target;
  const path = [];
  let cur = target;
  let guard = 0;
  while (cur && typeof cur === 'object' && safeGetProp(cur, 'nodeType') === 1 && guard < 100000) {
    path.push(cur);
    cur = safeGetProp(cur, 'parentNode');
    guard += 1;
  }
  path.reverse();
  return { target, path };
}

/**
 * 收集点 (x, y)（视口 CSS px，有限数）处可接收命中的元素，按层叠顺序
 * 从最上层到最下层排序（元素唯一，文本命中归并到父元素）。
 * 文档无布局盒/无根元素/敌对输入时返回 []，绝不抛错。
 * @param {any} doc
 * @param {number} x
 * @param {number} y
 * @returns {object[]}
 */
export function collectHitElementsAtPoint(doc, x, y) {
  try {
    if (!doc || typeof doc !== 'object') return [];
    if (typeof x !== 'number' || !Number.isFinite(x)) return [];
    if (typeof y !== 'number' || !Number.isFinite(y)) return [];
    const state = runHitTest(doc, x, y, {
      sideTables: resolveSideTablesFrom(null, doc),
      v2SideTables: resolveV2SideTablesFrom(null, doc),
      collectAll: true,
    });
    if (!state.candidates || state.candidates.length === 0) return [];
    const sorted = state.candidates.slice().sort((a, b) => {
      const cmp = compareStackKeys(b.key, a.key);
      if (cmp !== 0) return cmp;
      return b.order - a.order;
    });
    const out = [];
    const seen = new Set();
    for (const c of sorted) {
      const el = c.target;
      if (el && typeof el === 'object' && !seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    }
    return out;
  } catch {
    return [];
  }
}
