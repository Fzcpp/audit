/**
 * 浏览器宿主壳：实现 air-contracts/platform-contract.mjs 的 AirHostPlatform 全部 13 个方法，
 * 另含 publishDiagnostics / readDiagnostics（挂载 env.globalThis.__audit）。
 *
 * 边界约定：
 * - 本模块是唯一允许触达浏览器能力的边界，但所有能力（document、window、performance、
 *   requestAnimationFrame、FontFace、ResizeObserver、fetch、createImageBitmap、globalThis）
 *   一律经注入的 `env` 访问；零 Node 内置模块导入、零 DOM 全局标识符、无外部依赖。
 * - 仅创建一张屏幕 canvas（id="air-canvas"，挂入 env.document.body），不创建任何其它 DOM UI 节点；
 *   decodeImage / 字形栅格化均不向 DOM 插入节点。`options.canvas` 注入既有 canvas 时跳过自建与挂载，
 *   `options.gl` 注入既有 WebGL2 context 时跳过二次 `getContext`。
 * - WebGL2 缺失时 fail-fast：抛 Error("WebGL2 required: no fallback")，绝不回退 webgl / 2d。
 * - WebGL2 上下文身份（M988）：getWebGL2Context() 只在屏幕画布上取/缓存唯一
 *   屏幕上下文，且返回前以 isContextLost() 复查——已丢失的缓存（含注入 gl）
 *   先尝试一次 WEBGL_lose_context.restoreContext()，仍丢失则丢弃缓存并在
 *   屏幕画布上重新 getContext（宿主对同一画布返回同一上下文对象或新对象，
 *   由调用方按引用同一性判定），绝不死循环。getIsolatedWebGL2Context(el)
 *   （非契约附加方法）为非屏幕画布铸造独立的原生画布上下文并按元素身份
 *   WeakMap 缓存（同元素同 gl、异元素异 gl），丢失条目丢弃后重铸一次；
 *   铸造画布若与屏幕画布同一引用则 fail-fast，杜绝探针 loseContext 误伤屏幕。
 * - `options.contextAttributes` 与默认属性合并：只接受已知键且类型/枚举合法，非法一律抛 TypeError。
 *   默认属性即归一化后的 WebGL2 规范默认（M1181）：`depth: true`、`antialias: true`、
 *   `stencil: true`、`alpha: true`、`premultipliedAlpha: true`，其余为
 *   `desynchronized: false`、`powerPreference: 'high-performance'`。浏览器宿主是
 *   唯一建上下文的一侧，游戏在共享上下文就绪后以 `getContext('webgl2', attrs)` 请求
 *   的属性无法再改变既有上下文，故 depth/antialias 的 true 请求必须在建上下文
 *   前由默认属性承接（M1166 真实 Chrome 实测曾在注入 `getSharedWebGL2` 使 boot
 *   重建跳过时吃到 `depth: false, antialias: false` 默认）。
 * - 宿主画布工厂回退链（仅当未注入 canvas/gl）：`env.document.createElement("canvas")`
 *   → `env.realDocument.createElement("canvas")` → `env.createCanvas()`
 *   → `env.wx.createCanvas()`（wx 风格）；命中回退工厂时跳过 id 赋值与 body 挂载
 *   （wx 离屏画布无 DOM 语义）。四者皆缺时维持既有 fail-fast 报错。
 * - `fetchBytes` / `decodeImage` 对 wx 风格 fetch 的容忍仅限 `ok` 缺失
 *   （`res.ok === undefined`，wx fetch 非标准 Response 不带 `ok` 字段但提供
 *   `arrayBuffer()`）：不按失败处理。`res.ok === false` 一律 fail-fast 拒绝，
 *   即使响应带 `arrayBuffer()`——真实浏览器 404/500 的 Response 同样带
 *   `arrayBuffer()`，放宽会把错误页 HTML 当合法字节返回。
 * - wx 平台能力回退（M619，仅当对应浏览器能力缺失时命中，浏览器语义不变）：
 *   视口读 `wx.getWindowInfo()`（缺省再退 `wx.getSystemInfoSync()`）；
 *   `requestFrame`/`cancelFrame` 走 `wx.requestAnimationFrame`/`wx.cancelAnimationFrame`；
 *   `fetchBytes` 在无 `env.fetch` 时经 `wx.getFileSystemManager().readFileSync` 读包内文件；
 *   `decodeImage` 在无 `createImageBitmap`/`decodeImage` 钩子时经 `wx.createImage()` 解码；
 *   `onResize` 在无 ResizeObserver / window resize 时走 `wx.onWindowResize`。
 *   wx 宿主的 `createCanvas()` 首次调用返回屏幕画布，字形栅格化须优先
 *   `wx.createOffscreenCanvas()`（见 browser-glyph-rasterizer）。
 * - 错误形状统一（M632）：`fetchBytes` 的 fs/env.fetch/arrayBuffer 失败与
 *   `decodeImage` 的 fetch/blob/arrayBuffer/createImageBitmap/env.decodeImage
 *   钩子失败一律包成 `BrowserHost: fetch failed for <url>: <msg>` /
 *   `BrowserHost: decodeImage ...` 并保留 `.cause`（M648 补钩子腿与 nullish
 *   response 腿）；wx fs 的 `{errMsg,errCode}` 形状经 `describeError` 读出
 *   （不直接读 `err.message`，否则真实 wx 抛错会变成 `[object Object]`），
 *   数值与字符串 `errCode` 均保留（M648：垫片自身用 `WX_SHIM_*` 字符串码）。
 *   `decodeImage` 要求宽高为正数（0 尺寸视为解码失败）。
 * - `onResize` 后端选择：ResizeObserver → window resize → wx.onWindowResize；
 *   RO 构造/observe 抛错回退下一后端，全部失败才抛首个 RO 错误。
 *   `onInput` 无 window 时退化为仅 canvas 订阅（wx 无键盘事件）。
 * - `host.dispose()`（M632，非契约方法，叠加于 13 方法之上）：取消本宿主
 *   `requestFrame` 发出的帧、解除全部 `onInput`/`onResize` 订阅、清空字形
 *   缓存；幂等，dispose 后订阅/取帧 fail-fast。`air-web-boot` 的 teardown
 *   已按 `dispose()`/`close()` 探测形状，此方法会被自动拾取。调用方回调
 *   原样传入宿主 rAF（恒等性契约），已触发的帧 id 留在跟踪集中至
 *   cancel/dispose，长驻宿主的帧 id 集随帧数线性增长（M648 登记）。
 * - `createDocumentShim()` 无工厂时 fail-fast（M648 仅补错误提示）：真实虚拟
 *   文档工厂在 air-vnode（`createDocument`/`createVirtualDocument`），由宿主
 *   入口经参数或 `env.createDocument` 注入；本模块不直接依赖 air-vnode。
 * - 媒体能力状态（M889 + M931，非契约附加方法，叠加于 13 方法之上）：
 *   `getMediaState()` 返回鸭子类型状态 `{ pointer, hover, orientation,
 *   aspectRatio, pointerCoarse, anyPointer, anyHover, prefersReducedMotion }`
 *   （camelCase + kebab 别名），可直接作为 air-style `matchesMedia`（M848）/
 *   `viewport-env` 的 `viewport` 或 `options.viewport` / `options.env` /
 *   `options.media` 输入；`onMediaChange(cb)` 订阅上述状态变化（返回取消
 *   订阅函数），`matchMedia(query)` 提供标准 MediaQueryList 形状的查询对象
 *   （`addEventListener('change', fn, { once })` / `addListener` /
 *   `removeEventListener` / `removeListener` / `onchange` / 非 `change` 事件
 *   透传；`change` 仅当布尔 `matches` 翻转时同步派发 `{type,matches,media}`）。
 *   有真实 `window.matchMedia` 时从其派生 pointer/hover/`prefers-reduced-motion`
 *   并订阅其 `change`（无 `addEventListener` 时退 `addListener`，再退不可订阅）
 *   回流通知；wx 无 matchMedia 时走合理默认值（pointer `fine`、hover `hover`），
 *   `aspectRatio`/`orientation` 与宽高维度特性由当前 `getViewport()` 实时求值
 *   （窗口 `resize` / ResizeObserver / wx resize 时经 `onResize` 同步回流；
 *   `getMediaState()` 自身同步重查）。`createBrowserHost(env, options)` 还可经
 *   `options.pointer` / `options.hover` / `options.anyPointer` / `options.anyHover`
 *   / `options.prefersReducedMotion`（boolean 或 `'reduce'`/`'no-preference'`，
 *   kebab 别名接受）/ `options.mediaFeatures` 覆盖上述非维度特性（mediaFeatures
 *   最后应用，胜过顶层写法；原生订阅后续翻转仍可覆盖）。`getViewport()` 本身
 *   保持 `{ width, height, dpr }` 三字段契约不变，媒体字段经 `getMediaState()`
 *   暴露，避免污染既有深相等断言。
 */

import { AUDIT_GLOBAL_NAME } from '../air-contracts/diagnostics-contract.mjs';
import { normalizePointerLike } from './input-transform.mjs';
import { createGlyphRasterizer } from './browser-glyph-rasterizer.mjs';

export const SCREEN_CANVAS_ID = 'air-canvas';
export const WEBGL2_REQUIRED_MESSAGE = 'WebGL2 required: no fallback';

export const WEBGL2_CONTEXT_ATTRIBUTES = Object.freeze({
  alpha: true,
  premultipliedAlpha: true,
  antialias: true,
  depth: true,
  stencil: true,
  desynchronized: false,
  powerPreference: 'high-performance',
});

const WEBGL2_BOOLEAN_CONTEXT_KEYS = Object.freeze([
  'alpha',
  'depth',
  'stencil',
  'antialias',
  'premultipliedAlpha',
  'preserveDrawingBuffer',
  'failIfMajorPerformanceCaveat',
  'desynchronized',
]);

const WEBGL2_POWER_PREFERENCES = Object.freeze(['default', 'low-power', 'high-performance']);

const WEBGL2_VALID_CONTEXT_KEYS = new Set([...WEBGL2_BOOLEAN_CONTEXT_KEYS, 'powerPreference']);

const BROWSER_HOST_OPTION_KEYS = Object.freeze(['contextAttributes', 'canvas', 'gl', 'pointer', 'hover', 'anyPointer', 'anyHover', 'any-pointer', 'any-hover', 'prefersReducedMotion', 'prefers-reduced-motion', 'reducedMotion', 'mediaFeatures']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return true;
  // 跨 realm 普通对象（vm / iframe 另一 realm 的 `{}`）：其原型即该 realm 的
  // Object.prototype，原型链仅一层（原型的原型为 null），与本 realm 同形。
  // 类实例 / Date 等的原型链至少两层（Class.prototype -> Object.prototype），
  // 据此排除，维持既有 fail-closed 语义。
  try {
    return Object.getPrototypeOf(proto) === null;
  } catch {
    return false;
  }
}

function resolveHostDocument(env) {
  if (env.document && typeof env.document.createElement === 'function') return env.document;
  if (env.realDocument && typeof env.realDocument.createElement === 'function') return env.realDocument;
  return null;
}

function resolveHostCreateCanvas(env) {
  if (typeof env.createCanvas === 'function') {
    return () => env.createCanvas();
  }
  const wx = env.wx;
  if (wx && typeof wx === 'object' && typeof wx.createCanvas === 'function') {
    return () => wx.createCanvas();
  }
  return null;
}

function resolveWxApi(env, name) {
  const wx = env.wx;
  if (wx && typeof wx === 'object' && typeof wx[name] === 'function') return wx[name];
  return null;
}

function resolveWxReadFileSync(env) {
  const gfs = resolveWxApi(env, 'getFileSystemManager');
  if (!gfs) return null;
  let manager = null;
  try {
    manager = gfs.call(env.wx);
  } catch {
    return null;
  }
  if (manager && typeof manager.readFileSync === 'function') {
    return (path) => manager.readFileSync(path);
  }
  return null;
}

function wxImageSrc(url) {
  // wx.createImage 要求包内相对路径（分包相对路径另有 RET_NOT_EXISTS 约束，
  // 见 docs/07 §6.3）；浏览器风格的前导斜杠在此剥离，host 侧再按需补根。
  return String(url).replace(/^\/+/, '');
}

function resolveContextAttributes(overrides) {
  if (overrides === undefined) {
    return { ...WEBGL2_CONTEXT_ATTRIBUTES };
  }
  if (!isPlainObject(overrides)) {
    throw new TypeError('createBrowserHost: options.contextAttributes must be a plain object');
  }
  for (const key of Object.keys(overrides)) {
    if (!WEBGL2_VALID_CONTEXT_KEYS.has(key)) {
      throw new TypeError(`createBrowserHost: options.contextAttributes has unknown key "${key}" (allowed: ${[...WEBGL2_VALID_CONTEXT_KEYS].join(', ')})`);
    }
    const value = overrides[key];
    if (key === 'powerPreference') {
      if (!WEBGL2_POWER_PREFERENCES.includes(value)) {
        throw new TypeError(`createBrowserHost: options.contextAttributes.powerPreference must be one of ${WEBGL2_POWER_PREFERENCES.join(', ')}`);
      }
    } else if (typeof value !== 'boolean') {
      throw new TypeError(`createBrowserHost: options.contextAttributes.${key} must be a boolean`);
    }
  }
  return { ...WEBGL2_CONTEXT_ATTRIBUTES, ...overrides };
}

const MEDIA_FEATURE_OPTION_KINDS = new Map([
  ['pointer', 'pointer'],
  ['hover', 'hover'],
  ['anyPointer', 'anyPointer'],
  ['any-pointer', 'anyPointer'],
  ['anyHover', 'anyHover'],
  ['any-hover', 'anyHover'],
  ['prefersReducedMotion', 'prefersReducedMotion'],
  ['prefers-reduced-motion', 'prefersReducedMotion'],
  ['reducedMotion', 'prefersReducedMotion'],
]);

function validateMediaFeatureOption(kind, camelKey, value) {
  if (typeof value === 'boolean' && kind === 'prefersReducedMotion') return;
  if (kind === 'pointer' || kind === 'anyPointer') {
    if (!POINTER_VALUES.has(value)) {
      throw new TypeError(`createBrowserHost: options.${camelKey} must be one of ${[...POINTER_VALUES].join(', ')}`);
    }
    return;
  }
  if (kind === 'hover' || kind === 'anyHover') {
    if (!HOVER_VALUES.has(value)) {
      throw new TypeError(`createBrowserHost: options.${camelKey} must be one of ${[...HOVER_VALUES].join(', ')}`);
    }
    return;
  }
  if (value !== 'reduce' && value !== 'no-preference') {
    throw new TypeError(`createBrowserHost: options.${camelKey} must be 'reduce', 'no-preference', or a boolean`);
  }
}

function resolveBrowserHostOptions(options) {
  if (options === undefined) {
    return { canvas: undefined, gl: undefined, contextAttributes: undefined, mediaFeatures: undefined };
  }
  if (!isPlainObject(options)) {
    throw new TypeError('createBrowserHost: options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (!BROWSER_HOST_OPTION_KEYS.includes(key)) {
      throw new TypeError(`createBrowserHost: unknown option "${key}" (allowed: ${BROWSER_HOST_OPTION_KEYS.join(', ')})`);
    }
  }
  const canvas = options.canvas;
  const gl = options.gl;
  if (canvas !== undefined && (canvas === null || (typeof canvas !== 'object' && typeof canvas !== 'function'))) {
    throw new TypeError('createBrowserHost: options.canvas must be an object');
  }
  if (gl !== undefined && (gl === null || (typeof gl !== 'object' && typeof gl !== 'function'))) {
    throw new TypeError('createBrowserHost: options.gl must be an object');
  }
  if (gl !== undefined && canvas !== undefined) {
    const glCanvas = gl.canvas;
    if (glCanvas !== undefined && glCanvas !== canvas) {
      throw new TypeError('createBrowserHost: options.gl.canvas does not match options.canvas');
    }
  }
  // M931 host media-feature overrides: both camelCase and kebab spellings
  // are accepted (matching viewport-env / air-style conventions); when both
  // spellings set the same feature the camelCase spelling wins.
  const mediaFeatures = {};
  const setMediaFeature = (camelKey, value) => {
    const kind = MEDIA_FEATURE_OPTION_KINDS.get(camelKey);
    if (kind === undefined || value === undefined) return;
    validateMediaFeatureOption(kind, camelKey, value);
    mediaFeatures[kind] = value;
  };
  for (const camelKey of MEDIA_FEATURE_OPTION_KINDS.keys()) {
    if (camelKey.includes('-')) continue;
    setMediaFeature(camelKey, options[camelKey]);
  }
  for (const camelKey of MEDIA_FEATURE_OPTION_KINDS.keys()) {
    if (!camelKey.includes('-')) continue;
    const kind = MEDIA_FEATURE_OPTION_KINDS.get(camelKey);
    if (mediaFeatures[kind] === undefined) setMediaFeature(camelKey, options[camelKey]);
  }
  if (options.mediaFeatures !== undefined) {
    if (!isPlainObject(options.mediaFeatures)) {
      throw new TypeError('createBrowserHost: options.mediaFeatures must be a plain object');
    }
    for (const key of Object.keys(options.mediaFeatures)) {
      if (!MEDIA_FEATURE_OPTION_KINDS.has(key)) {
        throw new TypeError(`createBrowserHost: options.mediaFeatures has unknown feature "${key}" (allowed: ${[...MEDIA_FEATURE_OPTION_KINDS.keys()].join(', ')})`);
      }
      setMediaFeature(key, options.mediaFeatures[key]);
    }
  }
  return { canvas, gl, contextAttributes: options.contextAttributes, mediaFeatures };
}

/**
 * onInput 在画布上订阅的原生事件集合：Pointer Events 与 wheel。
 * 触摸的唯一规范流是 Pointer Events：真实浏览器对一次物理触摸同时触发
 * pointer*(pointerType='touch') 与 touch*，两者都转发会让下游 air-input 收到双份
 * 手势（重复 pointerdown/pointerup/click detail=2）。浏览器为触摸指针分配不与鼠标/
 * 笔冲突的 pointerId，且 normalizePointerLike 原样转发 pointerType，所以订阅
 * pointer* 已覆盖触摸 tap/drag 并天然逐指对应（多指同时抬起/pointercancel 各指针
 * 一条）。原始 touch* 不在此订阅、也不经 onInput 转发（normalizePointerLike 仍支持
 * 直接调用方归一化 touch*）。
 * 键盘事件单独挂在 window 上（见 WINDOW_KEY_EVENTS）；返回的 unsubscribe 会移除
 * 以下全部监听器。
 */
export const CANVAS_INPUT_EVENTS = Object.freeze([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'wheel',
]);

export const WINDOW_KEY_EVENTS = Object.freeze(['keydown', 'keyup']);

/**
 * M889 media-feature vocabulary the host can derive. `matchMedia()` answers
 * exactly these queries from live state; any other query fails closed
 * (`matches: false`), mirroring the env-state / air-style convention that
 * unknown features never match.
 */
export const MEDIA_QUERY_FEATURES = Object.freeze(['pointer', 'hover', 'any-pointer', 'any-hover', 'prefers-reduced-motion', 'aspect-ratio', 'min-aspect-ratio', 'max-aspect-ratio', 'orientation', 'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height']);

// wx / no-matchMedia defaults (M889): wx minigames are touch-capable, but
// the desktop-fine defaults match env-state and the air-style resolver so
// pointer/hover stay stable across hosts that cannot report them.
const DEFAULT_MEDIA_POINTER = 'fine';
const DEFAULT_MEDIA_HOVER = 'hover';

const POINTER_VALUES = new Set(['coarse', 'fine', 'none']);
const HOVER_VALUES = new Set(['hover', 'none']);

function mediaPointerFromMql(mql) {
  if (!mql || typeof mql !== 'object') return null;
  if (mql.media === '(pointer: coarse)') return mql.matches === true ? 'coarse' : null;
  if (mql.media === '(pointer: none)') return mql.matches === true ? 'none' : null;
  return null;
}

function mediaHoverFromMql(mql) {
  if (!mql || typeof mql !== 'object') return null;
  if (mql.media === '(hover: none)') return mql.matches === true ? 'none' : null;
  return null;
}

function mediaReducedMotionFromMql(mql) {
  if (!mql || typeof mql !== 'object') return null;
  if (mql.media === '(prefers-reduced-motion: reduce)') return mql.matches === true ? 'reduce' : null;
  return null;
}

function normalizeReducedMotionOption(value) {
  if (typeof value === 'boolean') return value ? 'reduce' : 'no-preference';
  return value;
}

function mediaStateReducedMotion(state) {
  return state.prefersReducedMotion ?? state['prefers-reduced-motion'] ?? 'no-preference';
}

function parseMediaQuery(query) {
  if (typeof query !== 'string') return null;
  const text = query.trim().toLowerCase();
  if (!text) return null;
  const m = /^\(\s*([a-z][a-z0-9-]*)\s*(?::\s*([^)]*?)\s*)?\)$/.exec(text);
  if (!m) return null;
  return { feature: m[1], value: m[2] === undefined ? null : m[2].trim() };
}

function parseAspectQueryValue(raw) {
  if (raw === null) return null;
  if (raw.includes('/')) {
    const parts = raw.split('/');
    if (parts.length !== 2) return null;
    const num = Number(parts[0].trim());
    const den = Number(parts[1].trim());
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseDimensionQueryValue(raw) {
  if (raw === null || !/^[0-9]*\.?[0-9]+(px)?$/.test(raw)) return null;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

function evaluateMediaQueryAgainstState(query, state) {
  const parsed = parseMediaQuery(query);
  if (!parsed || !state) return false;
  const { feature, value } = parsed;
  switch (feature) {
    case 'pointer': {
      if (value === null) return state.pointer !== 'none';
      return POINTER_VALUES.has(value) && state.pointer === value;
    }
    case 'any-pointer': {
      if (value === null) return state.anyPointer !== 'none';
      return POINTER_VALUES.has(value) && state.anyPointer === value;
    }
    case 'hover': {
      if (value === null) return state.hover !== 'none';
      return HOVER_VALUES.has(value) && state.hover === value;
    }
    case 'any-hover': {
      if (value === null) return state.anyHover !== 'none';
      return HOVER_VALUES.has(value) && state.anyHover === value;
    }
    case 'prefers-reduced-motion': {
      const motion = mediaStateReducedMotion(state);
      if (value === null) return motion === 'reduce';
      return (value === 'reduce' || value === 'no-preference') && motion === value;
    }
    case 'orientation': {
      if (value === null) return true;
      return (value === 'portrait' || value === 'landscape') && state.orientation === value;
    }
    case 'aspect-ratio':
    case 'min-aspect-ratio':
    case 'max-aspect-ratio': {
      if (!(state.aspectRatio > 0)) return false;
      const target = parseAspectQueryValue(value);
      if (target === null) return false;
      if (feature === 'aspect-ratio') {
        return Math.abs(state.aspectRatio - target) <= 1e-9 * Math.max(1, Math.abs(target));
      }
      if (feature === 'min-aspect-ratio') return state.aspectRatio >= target;
      return state.aspectRatio <= target;
    }
    case 'width':
    case 'min-width':
    case 'max-width': {
      const target = parseDimensionQueryValue(value);
      if (target === null || !(state.width > 0)) return false;
      if (feature === 'width') return state.width === target;
      return feature === 'min-width' ? state.width >= target : state.width <= target;
    }
    case 'height':
    case 'min-height':
    case 'max-height': {
      const target = parseDimensionQueryValue(value);
      if (target === null || !(state.height > 0)) return false;
      if (feature === 'height') return state.height === target;
      return feature === 'min-height' ? state.height >= target : state.height <= target;
    }
    default:
      return false;
  }
}

function mediaStatesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.pointer === b.pointer
    && a.hover === b.hover
    && a.anyPointer === b.anyPointer
    && a.anyHover === b.anyHover
    && a.prefersReducedMotion === b.prefersReducedMotion
    && a.orientation === b.orientation
    && a.aspectRatio === b.aspectRatio
    && a.width === b.width
    && a.height === b.height
    && a.dpr === b.dpr;
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Describe a thrown/returned host error uniformly: real `Error`s expose
 * `.message`, wx fs failures are plain `{ errMsg, errCode }` objects
 * (wx-env `fsError`), and fetch rejections may be non-Error values.
 */
function describeError(err) {
  if (err && typeof err === 'object') {
    if (typeof err.message === 'string' && err.message.length > 0) return err.message;
    if (typeof err.errMsg === 'string' && err.errMsg.length > 0) return err.errMsg;
  }
  if (typeof err === 'string' && err.length > 0) return err;
  return String(err);
}

function withCause(error, cause) {
  error.cause = cause;
  return error;
}

/**
 * `BrowserHost: fetch failed for <url>: <msg>` (+ ` (errCode <code>)` for wx
 * fs shapes). Accepts numeric errCodes and string codes alike: the wx shim's
 * own fsError uses `WX_SHIM_*` strings, real wx uses numbers.
 */
function wrapFetchError(url, err) {
  let suffix = '';
  if (err && typeof err === 'object') {
    const code = err.errCode;
    if ((typeof code === 'number' && Number.isFinite(code)) || (typeof code === 'string' && code.length > 0)) {
      // Avoid duplicating a code already named in the message (shim Errors
      // embed the code in errMsg but use a separate `code` property).
      if (!describeError(err).includes(String(code))) {
        suffix = ` (errCode ${code})`;
      }
    }
  }
  return withCause(new Error(`BrowserHost: fetch failed for ${url}: ${describeError(err)}${suffix}`), err);
}

function wrapDecodeError(message, err) {
  return withCause(new Error(`BrowserHost: decodeImage ${message}: ${describeError(err)}`), err);
}

function isArrayBuffer(value) {
  return value instanceof ArrayBuffer
    || (value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object ArrayBuffer]');
}

/**
 * @param {object} env 注入的浏览器环境
 * @param {object} [options]
 * @param {object} [options.contextAttributes] 与 WEBGL2_CONTEXT_ATTRIBUTES 合并的 WebGL2 上下文属性覆盖（已知键校验，非法抛 TypeError）
 * @param {object} [options.canvas] 注入既有屏幕 canvas，跳过自建与挂载；getWebGL2Context 在其上取上下文
 * @param {object} [options.gl] 注入既有 WebGL2 context，跳过 getContext；与 canvas 同传时校验 gl.canvas 一致
 */
export function createBrowserHost(env, options) {
  if (!env || typeof env !== 'object') {
    throw new TypeError('createBrowserHost requires an injected env object');
  }
  const resolvedOptions = resolveBrowserHostOptions(options);
  const contextAttributes = resolvedOptions.contextAttributes === undefined
    ? { ...WEBGL2_CONTEXT_ATTRIBUTES }
    : resolveContextAttributes(resolvedOptions.contextAttributes);

  let screenCanvas = resolvedOptions.canvas !== undefined ? resolvedOptions.canvas : null;
  let glContext = resolvedOptions.gl !== undefined ? resolvedOptions.gl : null;
  let glError = null;
  let disposed = false;
  // M889 media state: pointer/hover derive from window.matchMedia when the
  // host provides it, else the desktop defaults; aspectRatio/orientation/
  // width/height derive from the live viewport on every read. Subscribers
  // are notified only when the derived tuple actually changes. M931: host
  // overrides (options.pointer/hover/any*/prefersReducedMotion/mediaFeatures)
  // seed the non-dimension traits and win over the desktop defaults until a
  // native window.matchMedia value is probed (native subscriptions then own
  // later flips, as before). Wx's onWindowResize payload is the exception
  // where viewport numbers arrive as arguments, so those paths rebuild the
  // state cache against the payload dimensions instead of getViewport().
  const mediaOverrides = resolvedOptions.mediaFeatures ?? {};
  let mediaPointer = mediaOverrides.pointer ?? DEFAULT_MEDIA_POINTER;
  let mediaHover = mediaOverrides.hover ?? DEFAULT_MEDIA_HOVER;
  let mediaAnyPointer = mediaOverrides.anyPointer ?? null;
  let mediaAnyHover = mediaOverrides.anyHover ?? null;
  let mediaReducedMotion = normalizeReducedMotionOption(mediaOverrides.prefersReducedMotion ?? 'no-preference');
  let mediaStateCache = null;
  const mediaListeners = new Set();
  const mediaQueryLists = new Set();
  // M931 live-resize follow: set by ensureMediaResizeFollow() (lazy, on
  // first window-resize registration) so tracked MediaQueryList matches
  // recompute on resize even without an onResize/getMediaState call.
  let mediaResizeFollowAttached = false;
  let mediaResizeFollowWindow = null;
  let mediaResizeFollowHandler = null;
  // Live subscriptions/frames handed out by this host, released by dispose().
  const liveUnsubscribes = new Set();
  // Frame ids handed out by requestFrame; a fired id stays tracked until
  // cancel/dispose (cancelling a fired id is a harmless host no-op).
  const liveFrameIds = new Set();
  const glyphRasterizer = createGlyphRasterizer({ env });

  function assertNotDisposed() {
    if (disposed) throw new Error('BrowserHost has been disposed');
  }

  function trackUnsubscribe(unsubscribe) {
    liveUnsubscribes.add(unsubscribe);
    return function trackedUnsubscribe() {
      liveUnsubscribes.delete(unsubscribe);
      unsubscribe();
    };
  }

  function getScreenCanvas() {
    if (screenCanvas) return screenCanvas;
    if (glContext && glContext.canvas && typeof glContext.canvas === 'object') {
      screenCanvas = glContext.canvas;
      return screenCanvas;
    }
    const doc = resolveHostDocument(env);
    if (!doc) {
      const wxCreateCanvas = resolveHostCreateCanvas(env);
      if (!wxCreateCanvas) {
        throw new Error('BrowserHost.getScreenCanvas requires env.document.createElement');
      }
      const wxCanvas = wxCreateCanvas();
      if (!wxCanvas || typeof wxCanvas !== 'object') {
        throw new Error('BrowserHost.getScreenCanvas: env.createCanvas() returned invalid element');
      }
      screenCanvas = wxCanvas;
      return screenCanvas;
    }
    const canvas = doc.createElement('canvas');
    if (!canvas || typeof canvas !== 'object') {
      throw new Error('BrowserHost.getScreenCanvas: env.document.createElement("canvas") returned invalid element');
    }
    if (canvas.id !== SCREEN_CANVAS_ID) canvas.id = SCREEN_CANVAS_ID;
    if (doc.body && typeof doc.body.appendChild === 'function') {
      doc.body.appendChild(canvas);
    }
    screenCanvas = canvas;
    return screenCanvas;
  }

  function isLostGl(ctx) {
    try {
      return !!ctx && typeof ctx.isContextLost === 'function' && ctx.isContextLost() === true;
    } catch {
      return false;
    }
  }

  function getWebGL2Context() {
    // M988: never hand out a cached context that reports lost. A lost
    // cache entry (and a lost injected gl) is dropped so the next lines
    // re-acquire cleanly; restoreContext is attempted once per loss in
    // case the host can bring the same context back. No retry loop —
    // a context that stays lost after one restore attempt is returned
    // by getContext semantics below (or fails closed), never spun on.
    if (glContext && isLostGl(glContext)) {
      const lostContext = glContext;
      glContext = null;
      try {
        const ext = typeof lostContext.getExtension === 'function'
          ? lostContext.getExtension('WEBGL_lose_context')
          : null;
        if (ext && typeof ext.restoreContext === 'function') ext.restoreContext();
      } catch {
        // Best-effort restore; re-acquisition below decides the outcome.
      }
      if (glContext === null && !isLostGl(lostContext)) {
        glContext = lostContext;
        return glContext;
      }
      glContext = null;
      glError = null;
    }
    if (glContext) return glContext;
    if (glError) throw glError;
    if (resolvedOptions.gl !== undefined) {
      glContext = resolvedOptions.gl;
      if (isLostGl(glContext)) {
        glContext = null;
        glError = new Error(WEBGL2_REQUIRED_MESSAGE);
        throw glError;
      }
      return glContext;
    }
    const canvas = getScreenCanvas();
    if (typeof canvas.getContext !== 'function') {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    let ctx;
    try {
      ctx = canvas.getContext('webgl2', { ...contextAttributes });
    } catch (err) {
      // getContext 抛错（而非返回 null）同样缓存，保证单实例语义：重复调用
      // 抛同一错误对象，不重复触达宿主 getContext。
      glError = err instanceof Error ? err : new Error(String(err));
      throw glError;
    }
    if (!ctx) {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    if (isLostGl(ctx)) {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    glContext = ctx;
    return glContext;
  }

  // M988: isolated per-element WebGL2 acquisition for non-screen canvases.
  // Mints a throwaway native canvas (never the screen canvas) and returns
  // its own webgl2 context, cached per element identity so repeated calls
  // for the same element return the same gl while different elements get
  // different contexts. A lost cached entry is dropped and re-minted once.
  const isolatedGlCache = new WeakMap();
  function getIsolatedWebGL2Context(element) {
    if (!element || (typeof element !== 'object' && typeof element !== 'function')) {
      throw new TypeError('BrowserHost.getIsolatedWebGL2Context requires a canvas element object');
    }
    const cached = isolatedGlCache.get(element);
    if (cached && !isLostGl(cached)) return cached;
    if (cached) isolatedGlCache.delete(element);
    let canvas = null;
    const doc = resolveHostDocument(env);
    if (doc) {
      canvas = doc.createElement('canvas');
    } else {
      const wxCreateCanvas = resolveHostCreateCanvas(env);
      if (wxCreateCanvas) canvas = wxCreateCanvas();
    }
    if (!canvas || typeof canvas !== 'object' || typeof canvas.getContext !== 'function') {
      throw new Error('BrowserHost.getIsolatedWebGL2Context: no detached canvas factory available');
    }
    if (screenCanvas && canvas === screenCanvas) {
      throw new Error('BrowserHost.getIsolatedWebGL2Context: factory returned the screen canvas');
    }
    const ctx = canvas.getContext('webgl2', { ...contextAttributes });
    if (!ctx || isLostGl(ctx)) {
      throw new Error(WEBGL2_REQUIRED_MESSAGE);
    }
    isolatedGlCache.set(element, ctx);
    return ctx;
  }

  function getContextAttributes() {
    return Object.freeze({ ...contextAttributes });
  }

  function getViewport() {
    const win = env.window && typeof env.window === 'object' ? env.window : {};
    let width = finiteOr(win.innerWidth, finiteOr(env.innerWidth, 0));
    let height = finiteOr(win.innerHeight, finiteOr(env.innerHeight, 0));
    let rawDpr = finiteOr(win.devicePixelRatio, finiteOr(env.devicePixelRatio, 1));
    if (!(width > 0) || !(height > 0)) {
      // wx 宿主无 window.innerWidth：查 getWindowInfo（缺省再查 getSystemInfoSync）。
      const infoApi = resolveWxApi(env, 'getWindowInfo') || resolveWxApi(env, 'getSystemInfoSync');
      if (infoApi) {
        let info = null;
        try {
          info = infoApi.call(env.wx);
        } catch {
          info = null;
        }
        if (info && typeof info === 'object') {
          if (!(width > 0)) width = finiteOr(info.windowWidth, width);
          if (!(height > 0)) height = finiteOr(info.windowHeight, height);
          if (!('devicePixelRatio' in win) && !('devicePixelRatio' in env)) {
            rawDpr = finiteOr(info.pixelRatio, rawDpr);
          }
        }
      }
    }
    const dpr = rawDpr > 0 ? rawDpr : 1;
    return { width, height, dpr };
  }

  // ---- M889 media-feature state hooks -------------------------------------
  // pointer/hover come from the real window.matchMedia when present (probed
  // lazily on first read/subscribe so a hostile getter cannot break host
  // construction); wx and matchMedia-less hosts keep the desktop defaults.
  // aspectRatio/orientation/width/height re-derive from the live viewport on
  // every read, so resize-driven flips are picked up by the next sync.
  let nativeMediaProbed = false;
  let nativeMediaDisposers = [];

  function buildMediaState(pointer, hover, vpOverride) {
    const vp = vpOverride ?? getViewport();
    const aspectRatio = vp.height > 0 && vp.width > 0 ? vp.width / vp.height : null;
    const orientation = vp.height >= vp.width ? 'portrait' : 'landscape';
    const anyPointer = mediaAnyPointer ?? pointer;
    const anyHover = mediaAnyHover ?? hover;
    return Object.freeze({
      width: vp.width,
      height: vp.height,
      dpr: vp.dpr,
      devicePixelRatio: vp.dpr,
      pointer,
      'pointer-coarse': pointer === 'coarse',
      pointerCoarse: pointer === 'coarse',
      hover,
      anyPointer,
      'any-pointer': anyPointer,
      anyHover,
      'any-hover': anyHover,
      prefersReducedMotion: mediaReducedMotion,
      'prefers-reduced-motion': mediaReducedMotion,
      orientation,
      aspectRatio,
      'aspect-ratio': aspectRatio,
    });
  }

  function syncMediaState(vpOverride) {
    const next = buildMediaState(mediaPointer, mediaHover, vpOverride);
    const prev = mediaStateCache;
    mediaStateCache = next;
    if (mediaStatesEqual(prev, next)) return next;
    const pending = [];
    for (const mql of Array.from(mediaQueryLists)) {
      const matches = evaluateMediaQueryAgainstState(mql.media, next);
      if (matches !== mql.matches) {
        mql.matches = matches;
        pending.push([mql, { type: 'change', media: mql.media, matches }]);
      }
    }
    for (const [mql, event] of pending) {
      const changeSet = mql._listeners.get('change');
      if (changeSet) {
        for (const entry of Array.from(changeSet)) {
          // `{ once: true }` entries deregister before invocation, so a
          // listener that re-reads state cannot fire twice.
          if (entry && typeof entry === 'object' && entry.once) changeSet.delete(entry);
          const listener = entry && typeof entry === 'object' && 'fn' in entry ? entry.fn : entry;
          try { listener(event, mql); } catch { /* listener errors stay isolated */ }
        }
      }
      if (typeof mql.onchange === 'function') {
        try { mql.onchange(event); } catch { /* isolated */ }
      }
    }
    for (const cb of Array.from(mediaListeners)) {
      try { cb(next, prev); } catch { /* subscriber errors stay isolated */ }
    }
    return next;
  }

  function ensureNativeMediaSubscriptions() {
    if (nativeMediaProbed) return;
    nativeMediaProbed = true;
    const win = env.window && typeof env.window === 'object' ? env.window : null;
    const matchMediaFn = win && typeof win.matchMedia === 'function' ? win.matchMedia : null;
    if (!matchMediaFn) return;
    nativeMediaDisposers = [];
    const disposers = nativeMediaDisposers;
    for (const query of ['(pointer: coarse)', '(pointer: none)', '(hover: none)', '(prefers-reduced-motion: reduce)']) {
      let mql = null;
      try { mql = matchMediaFn.call(win, query); } catch { continue; }
      if (!mql || typeof mql !== 'object') continue;
      const pointer = mediaPointerFromMql(mql);
      if (pointer !== null) mediaPointer = pointer;
      const hover = mediaHoverFromMql(mql);
      if (hover !== null) mediaHover = hover;
      const reducedMotion = mediaReducedMotionFromMql(mql);
      if (reducedMotion !== null) mediaReducedMotion = reducedMotion;
      const onNativeChange = () => {
        // The firing MQL now reports its complement: coarse firing with
        // matches=false means pointer left coarse (back to the fine default
        // unless the none MQL says otherwise); hover-none firing with
        // matches=false means hover returned. The reduced-motion MQL fires
        // with matches=true while 'reduce' is active.
        if (mql.media === '(pointer: coarse)') {
          mediaPointer = mql.matches === true ? 'coarse' : (mediaPointer === 'coarse' ? DEFAULT_MEDIA_POINTER : mediaPointer);
        } else if (mql.media === '(pointer: none)') {
          if (mql.matches === true) mediaPointer = 'none';
          else if (mediaPointer === 'none') mediaPointer = DEFAULT_MEDIA_POINTER;
        } else if (mql.media === '(hover: none)') {
          mediaHover = mql.matches === true ? 'none' : 'hover';
        } else if (mql.media === '(prefers-reduced-motion: reduce)') {
          mediaReducedMotion = mql.matches === true ? 'reduce' : 'no-preference';
        }
        if (mediaAnyPointer === null) {
          // no host override: any-pointer tracks the primary pointer
        } else if (mql.media === '(pointer: coarse)' || mql.media === '(pointer: none)') {
          mediaAnyPointer = mediaPointer;
        }
        if (mediaAnyHover === null) {
          // no host override: any-hover tracks the primary hover
        } else if (mql.media === '(hover: none)') {
          mediaAnyHover = mediaHover;
        }
        syncMediaState();
      };
      try {
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', onNativeChange);
          disposers.push(() => {
            try { if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onNativeChange); } catch { /* best-effort */ }
          });
        } else if (typeof mql.addListener === 'function') {
          mql.addListener(onNativeChange);
          disposers.push(() => {
            try { if (typeof mql.removeListener === 'function') mql.removeListener(onNativeChange); } catch { /* best-effort */ }
          });
        }
      } catch { /* non-subscribable MQL: values still read once above */ }
    }
  }

  function getMediaState() {
    ensureNativeMediaSubscriptions();
    // Re-sync before returning so dimension-driven flips (aspect/orientation)
    // are never lost even when no resize handler fired.
    return syncMediaState();
  }

  function refreshMediaStateFromViewport(vpOverride) {
    // Resize paths reach here once: re-derive from the live viewport so a
    // size flip notifies subscribers even without pointer/hover movement.
    return syncMediaState(vpOverride);
  }

  function ensureMediaResizeFollow() {
    if (mediaResizeFollowAttached) return;
    const win = env.window && typeof env.window === 'object' ? env.window : null;
    if (!win || typeof win.addEventListener !== 'function') return;
    mediaResizeFollowAttached = true;
    mediaResizeFollowWindow = win;
    mediaResizeFollowHandler = () => syncMediaState();
    try {
      win.addEventListener('resize', mediaResizeFollowHandler);
    } catch {
      mediaResizeFollowAttached = false;
      mediaResizeFollowWindow = null;
      mediaResizeFollowHandler = null;
    }
  }

  function onMediaChange(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onMediaChange requires a callback function');
    }
    assertNotDisposed();
    ensureNativeMediaSubscriptions();
    syncMediaState();
    mediaListeners.add(cb);
    let active = true;
    return trackUnsubscribe(function unsubscribeMedia() {
      if (!active) return;
      active = false;
      mediaListeners.delete(cb);
    });
  }

  function matchMedia(query) {
    assertNotDisposed();
    const media = query === null || query === undefined ? '' : String(query);
    ensureMediaResizeFollow();
    ensureNativeMediaSubscriptions();
    const state = syncMediaState();
    const listeners = new Map();
    const mql = {
      media,
      matches: evaluateMediaQueryAgainstState(media, state),
      onchange: null,
      _listeners: listeners,
      addEventListener(type, listener, options) {
        if (typeof listener !== 'function') return;
        const key = String(type);
        if (!listeners.has(key)) listeners.set(key, new Set());
        const set = listeners.get(key);
        // M931: `{ once: true }` entries are stored as wrapper objects so
        // removal by the plain function reference still works and the
        // change dispatcher can deregister them before invocation.
        const once = key === 'change' && options && typeof options === 'object' && options.once === true;
        const entry = once ? { fn: listener, once: true } : listener;
        // Same-function dedupe keeps entries unique (a second registration
        // of the same callback, plain or once, replaces the first).
        for (const existing of Array.from(set)) {
          const existingFn = existing && typeof existing === 'object' && 'fn' in existing ? existing.fn : existing;
          if (existingFn === listener) set.delete(existing);
        }
        set.add(entry);
      },
      removeEventListener(type, listener) {
        const set = listeners.get(String(type));
        if (!set) return;
        for (const existing of Array.from(set)) {
          const existingFn = existing && typeof existing === 'object' && 'fn' in existing ? existing.fn : existing;
          if (existingFn === listener) set.delete(existing);
        }
      },
      addListener(listener) { mql.addEventListener('change', listener); },
      removeListener(listener) { mql.removeEventListener('change', listener); },
      dispatchEvent(event) {
        if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type === '') {
          throw new TypeError('dispatchEvent requires an event with a non-empty type');
        }
        const set = listeners.get(event.type);
        if (set) {
          for (const entry of Array.from(set)) {
            if (entry && typeof entry === 'object' && entry.once) set.delete(entry);
            const listener = entry && typeof entry === 'object' && 'fn' in entry ? entry.fn : entry;
            try { listener(event, mql); } catch { /* isolated */ }
          }
        }
        if (event.type === 'change' && typeof mql.onchange === 'function' && event !== mql._lastEvent) {
          try { mql.onchange(event); } catch { /* isolated */ }
        }
        return event.defaultPrevented ? false : true;
      },
    };
    mediaQueryLists.add(mql);
    return mql;
  }

  function now() {
    if (env.performance && typeof env.performance.now === 'function') {
      return env.performance.now();
    }
    return Date.now();
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.requestFrame requires a callback function');
    }
    assertNotDisposed();
    // The caller's callback goes to the host rAF unwrapped (identity tests
    // pin this); only the returned id is tracked for dispose().
    let frameId;
    if (typeof env.requestAnimationFrame === 'function') {
      frameId = env.requestAnimationFrame(cb);
    } else if (env.window && typeof env.window.requestAnimationFrame === 'function') {
      frameId = env.window.requestAnimationFrame(cb);
    } else {
      const wxRaf = resolveWxApi(env, 'requestAnimationFrame');
      if (!wxRaf) {
        throw new Error('BrowserHost.requestFrame: requestAnimationFrame unavailable');
      }
      frameId = wxRaf.call(env.wx, cb);
    }
    liveFrameIds.add(frameId);
    return frameId;
  }

  function cancelFrame(id) {
    liveFrameIds.delete(id);
    if (disposed) return;
    if (typeof env.cancelAnimationFrame === 'function') {
      env.cancelAnimationFrame(id);
      return;
    }
    if (env.window && typeof env.window.cancelAnimationFrame === 'function') {
      env.window.cancelAnimationFrame(id);
      return;
    }
    const wxCaf = resolveWxApi(env, 'cancelAnimationFrame');
    if (wxCaf) {
      wxCaf.call(env.wx, id);
      return;
    }
    throw new Error('BrowserHost.cancelFrame: cancelAnimationFrame unavailable');
  }

  function loadFont(family, bytes) {
    return glyphRasterizer.loadFont(family, bytes);
  }

  function rasterizeGlyph(codePoint, font) {
    return glyphRasterizer.rasterizeGlyph(codePoint, font);
  }

  function normalizeDecoded(out) {
    if (!out || typeof out !== 'object') {
      throw new Error('BrowserHost.decodeImage: image decoder returned null');
    }
    // Zero/negative sizes are decode failures, not successes: a wx image
    // that fires onload before dimensions land (0x0) or a bitmap decoder
    // returning an empty bitmap must not upload a degenerate texture.
    if (
      out.image && typeof out.image === 'object'
      && Number.isFinite(out.width) && out.width > 0
      && Number.isFinite(out.height) && out.height > 0
    ) {
      return { image: out.image, width: out.width, height: out.height };
    }
    if (
      Number.isFinite(out.width) && out.width > 0
      && Number.isFinite(out.height) && out.height > 0
    ) {
      return { image: out, width: out.width, height: out.height };
    }
    throw new Error('BrowserHost.decodeImage: decoded image has no positive numeric width/height');
  }

  function wrapBlob(bytes) {
    if (typeof env.Blob === 'function') return new env.Blob([bytes]);
    return bytes;
  }

  function decodeWithWxImage(url) {
    const createImage = resolveWxApi(env, 'createImage');
    if (!createImage) return null;
    return new Promise((resolve, reject) => {
      let image;
      try {
        image = createImage.call(env.wx);
      } catch (err) {
        reject(err);
        return;
      }
      if (!image || typeof image !== 'object') {
        reject(new Error('BrowserHost.decodeImage: env.wx.createImage() returned invalid element'));
        return;
      }
      let settled = false;
      image.onload = () => {
        if (settled) return;
        settled = true;
        try {
          resolve(normalizeDecoded(image));
        } catch (err) {
          reject(err);
        }
      };
      image.onerror = (event) => {
        if (settled) return;
        settled = true;
        reject(new Error(`BrowserHost: decodeImage wx.createImage failed for ${url}`));
      };
      // wx Image 只有在 src 赋值后才开始解码（见 platform/wx/wx-env ShimImage）。
      image.src = wxImageSrc(url);
    });
  }

  async function decodeImage(srcOrBytes) {
    const isUrl = typeof srcOrBytes === 'string';
    const isBinary = ArrayBuffer.isView(srcOrBytes) || isArrayBuffer(srcOrBytes);
    if (!isUrl && !isBinary) {
      throw new TypeError('BrowserHost.decodeImage requires a URL string or binary bytes');
    }
    if (typeof env.decodeImage === 'function') {
      let hooked;
      try {
        hooked = await env.decodeImage(srcOrBytes);
      } catch (err) {
        throw wrapDecodeError(`env.decodeImage failed for ${isUrl ? srcOrBytes : 'binary input'}`, err);
      }
      return normalizeDecoded(hooked);
    }
    if (typeof env.createImageBitmap !== 'function') {
      // wx 宿主兜底：URL 经 wx.createImage 解码（字节输入无 URL 可设，仍 fail-fast；
      // 字节解码需 platform/wx 的 data-URI/临时文件接缝，见 M632 报告 G5/F2）。
      if (isUrl) {
        const viaWx = decodeWithWxImage(srcOrBytes);
        if (viaWx) return viaWx;
      }
      throw new Error('BrowserHost.decodeImage requires env.createImageBitmap or env.decodeImage hook (or wx.createImage for URL input)');
    }
    let input = srcOrBytes;
    if (typeof srcOrBytes === 'string') {
      if (typeof env.fetch !== 'function') {
        throw new Error('BrowserHost.decodeImage(url) requires env.fetch');
      }
      let res;
      try {
        res = await env.fetch(srcOrBytes);
      } catch (err) {
        throw wrapDecodeError(`fetch failed for ${srcOrBytes}`, err);
      }
      if (!res) {
        throw wrapDecodeError(`fetch failed for ${srcOrBytes}`, 'env.fetch resolved without a response');
      }
      if (res.ok === false) {
        throw new Error(`BrowserHost: decodeImage fetch failed (${res.status}) for ${srcOrBytes}`);
      }
      try {
        if (typeof res.blob === 'function') input = await res.blob();
        else if (typeof res.arrayBuffer === 'function') input = await res.arrayBuffer();
        else input = res;
      } catch (err) {
        throw wrapDecodeError(`fetch failed for ${srcOrBytes}`, err);
      }
    } else if (srcOrBytes instanceof Uint8Array) {
      input = wrapBlob(srcOrBytes);
    } else if (ArrayBuffer.isView(srcOrBytes)) {
      input = wrapBlob(new Uint8Array(srcOrBytes.buffer, srcOrBytes.byteOffset, srcOrBytes.byteLength));
    } else {
      input = wrapBlob(new Uint8Array(srcOrBytes));
    }
    let image;
    try {
      image = await env.createImageBitmap(input);
    } catch (err) {
      throw wrapDecodeError(`createImageBitmap failed for ${isUrl ? srcOrBytes : 'binary input'}`, err);
    }
    return normalizeDecoded(image);
  }

  async function fetchBytes(url) {
    if (typeof url !== 'string' || url.length === 0) {
      throw new TypeError('BrowserHost.fetchBytes requires a non-empty url string');
    }
    if (typeof env.fetch !== 'function') {
      // wx 宿主兜底：包内文件经 getFileSystemManager().readFileSync 同步读取。
      const readFileSync = resolveWxReadFileSync(env);
      if (!readFileSync) {
        throw new Error('BrowserHost.fetchBytes requires env.fetch');
      }
      let out;
      try {
        out = readFileSync(url);
      } catch (err) {
        throw wrapFetchError(url, err);
      }
      if (ArrayBuffer.isView(out)) {
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      }
      if (isArrayBuffer(out)) return new Uint8Array(out);
      throw new Error(`BrowserHost: fetch response has no arrayBuffer() for ${url}`);
    }
    let res;
    try {
      res = await env.fetch(url);
    } catch (err) {
      throw wrapFetchError(url, err);
    }
    if (!res) throw wrapFetchError(url, 'env.fetch resolved without a response');
    // ok === false 一律失败（含带 arrayBuffer 的真实 404/500 Response）；
    // 仅 ok 缺失（undefined，wx 风格非标准 Response）不判失败。
    if (res.ok === false) throw new Error(`BrowserHost: fetch failed (${res.status}) for ${url}`);
    if (typeof res.arrayBuffer === 'function') {
      let buf;
      try {
        buf = await res.arrayBuffer();
      } catch (err) {
        throw wrapFetchError(url, err);
      }
      if (ArrayBuffer.isView(buf)) {
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      if (isArrayBuffer(buf)) return new Uint8Array(buf);
      throw new Error(`BrowserHost: fetch response arrayBuffer() returned invalid data for ${url}`);
    }
    if (ArrayBuffer.isView(res)) {
      return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
    }
    if (isArrayBuffer(res)) return new Uint8Array(res);
    throw new Error(`BrowserHost: fetch response has no arrayBuffer() for ${url}`);
  }

  function canvasRectOf(canvas) {
    if (canvas && typeof canvas.getBoundingClientRect === 'function') {
      const raw = canvas.getBoundingClientRect();
      if (raw && typeof raw === 'object') {
        return {
          left: finiteOr(raw.left, 0),
          top: finiteOr(raw.top, 0),
          width: finiteOr(raw.width, 0),
          height: finiteOr(raw.height, 0),
        };
      }
    }
    return { left: 0, top: 0, width: finiteOr(canvas && canvas.width, 0), height: finiteOr(canvas && canvas.height, 0) };
  }

  function onInput(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onInput requires a callback function');
    }
    assertNotDisposed();
    const canvas = getScreenCanvas();
    if (typeof canvas.addEventListener !== 'function') {
      throw new Error('BrowserHost.onInput: screen canvas lacks addEventListener');
    }
    // wx 宿主无 window/键盘事件：退化为仅 canvas 订阅，不因缺 window 整体失败。
    const win = env.window && typeof env.window.addEventListener === 'function' ? env.window : null;

    const attached = [];
    let active = true;

    function attach(target, type) {
      const handler = (rawEv) => {
        if (!active) return;
        const options = target === canvas
          ? { canvasRect: canvasRectOf(canvas), now: () => now() }
          : { canvasRect: { left: 0, top: 0 }, now: () => now() };
        const normalized = normalizePointerLike(rawEv, options);
        if (normalized) cb(normalized);
      };
      target.addEventListener(type, handler);
      attached.push([target, type, handler]);
    }

    for (const type of CANVAS_INPUT_EVENTS) attach(canvas, type);
    if (win) {
      for (const type of WINDOW_KEY_EVENTS) attach(win, type);
    }

    return trackUnsubscribe(function unsubscribeInput() {
      if (!active) return;
      active = false;
      for (const [target, type, handler] of attached) {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener(type, handler);
        }
      }
      attached.length = 0;
    });
  }

  function onResize(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onResize requires a callback function');
    }
    assertNotDisposed();
    let resizeObserverError = null;
    if (typeof env.ResizeObserver === 'function') {
      try {
        const target = getScreenCanvas();
        const Observer = env.ResizeObserver;
        let active = true;
        const observer = new Observer(() => {
          if (active) { getMediaState(); cb(getViewport()); }
        });
        observer.observe(target);
        return trackUnsubscribe(function unobserve() {
          if (!active) return;
          active = false;
          observer.disconnect();
        });
      } catch (err) {
        // Broken/hostile RO: fall through to window-resize, then wx.
        resizeObserverError = err;
      }
    }
    const win = env.window;
    if (win && typeof win.addEventListener === 'function' && typeof win.removeEventListener === 'function') {
      let active = true;
      const handler = () => {
        if (active) { getMediaState(); cb(getViewport()); }
      };
      win.addEventListener('resize', handler);
      return trackUnsubscribe(function offResize() {
        if (!active) return;
        active = false;
        win.removeEventListener('resize', handler);
      });
    }
    const onWxResize = resolveWxApi(env, 'onWindowResize');
    if (onWxResize) {
      // wx 宿主无 DOM resize 事件：订阅 wx.onWindowResize，回调 payload 形态
      // 则直接换算为视口，否则重查 getViewport()。
      let active = true;
      const offWx = resolveWxApi(env, 'offWindowResize');
      const handler = (payload) => {
        if (!active) return;
        if (payload && typeof payload === 'object'
          && Number.isFinite(payload.windowWidth) && Number.isFinite(payload.windowHeight)) {
          // M931: wx payloads carry viewport numbers as arguments, so the
          // media sync must rebuild against them (getViewport() may still
          // read the old wx info values). The onResize callback still
          // receives the payload-derived viewport verbatim.
          const vp = {
            width: payload.windowWidth,
            height: payload.windowHeight,
            dpr: finiteOr(payload.pixelRatio, getViewport().dpr),
          };
          syncMediaState(vp);
          cb(vp);
          return;
        }
        getMediaState();
        cb(getViewport());
      };
      onWxResize.call(env.wx, handler);
      return trackUnsubscribe(function offWxResize() {
        if (!active) return;
        active = false;
        if (offWx) {
          try {
            offWx.call(env.wx, handler);
          } catch { /* unsubscribe best-effort; active guard already stops cb */ }
        }
      });
    }
    if (resizeObserverError) throw resizeObserverError;
    throw new Error('BrowserHost.onResize requires env.ResizeObserver or env.window resize events');
  }

  /**
   * Additive teardown (not part of the 13-method AirHostPlatform contract):
   * cancels frames this host handed out, unsubscribes every live
   * onInput/onResize subscription, and clears the glyph rasterizer cache.
   * Idempotent; `air-web-boot` teardown already probes `dispose()`/`close()`.
   */
  function dispose() {
    if (disposed) return { disposed: true, alreadyDisposed: true };
    // Cancel frames while still undisposed: cancelFrame no-ops once disposed.
    const frames = Array.from(liveFrameIds);
    liveFrameIds.clear();
    for (const id of frames) {
      try { cancelFrame(id); } catch { /* best-effort teardown */ }
    }
    disposed = true;
    const unsubscribes = Array.from(liveUnsubscribes);
    liveUnsubscribes.clear();
    for (const unsubscribe of unsubscribes) {
      try { unsubscribe(); } catch { /* best-effort teardown */ }
    }
    // M889: drop native matchMedia subscriptions and media subscribers.
    for (const disposeNative of nativeMediaDisposers) {
      try { disposeNative(); } catch { /* best-effort teardown */ }
    }
    nativeMediaDisposers = [];
    if (mediaResizeFollowAttached && mediaResizeFollowWindow && mediaResizeFollowHandler) {
      try {
        if (typeof mediaResizeFollowWindow.removeEventListener === 'function') {
          mediaResizeFollowWindow.removeEventListener('resize', mediaResizeFollowHandler);
        }
      } catch { /* best-effort teardown */ }
    }
    mediaResizeFollowAttached = false;
    mediaResizeFollowWindow = null;
    mediaResizeFollowHandler = null;
    mediaListeners.clear();
    mediaQueryLists.clear();
    try { glyphRasterizer.clearCache(); } catch { /* best-effort teardown */ }
    return { disposed: true, alreadyDisposed: false };
  }

  function createDocumentShim(createDocumentFn) {
    const factory = createDocumentFn === undefined && typeof env.createDocument === 'function'
      ? env.createDocument
      : createDocumentFn;
    if (typeof factory !== 'function') {
      throw new TypeError('BrowserHost.createDocumentShim requires the injected document factory function (pass createDocumentShim(factory) or set env.createDocument)');
    }
    return factory(host);
  }

  function diagnosticsTarget() {
    return env.globalThis && typeof env.globalThis === 'object' ? env.globalThis : env;
  }

  function publishDiagnostics(snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError('BrowserHost.publishDiagnostics requires a snapshot object');
    }
    diagnosticsTarget()[AUDIT_GLOBAL_NAME] = snapshot;
    return snapshot;
  }

  function readDiagnostics() {
    const target = diagnosticsTarget();
    const value = target[AUDIT_GLOBAL_NAME];
    return value === undefined ? null : value;
  }

  const host = {
    getScreenCanvas,
    getWebGL2Context,
    getIsolatedWebGL2Context,
    getContextAttributes,
    getViewport,
    now,
    requestFrame,
    cancelFrame,
    loadFont,
    rasterizeGlyph,
    decodeImage,
    fetchBytes,
    onInput,
    onResize,
    getMediaState,
    onMediaChange,
    matchMedia,
    createDocumentShim,
    publishDiagnostics,
    readDiagnostics,
    dispose,
  };

  return host;
}
