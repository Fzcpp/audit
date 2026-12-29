/**
 * AIR1 静态浏览器适配宿主运行时（终态引擎，无 DOM 覆盖层）。
 *
 * 由 `<out-root>/<id>/index.html` 的模块脚本调用 `bootAirAdapter(config)` 启动：
 *   - 以 `./game/` 作为 baseUrl、`../__engine/` 作为共享引擎资产根（全部相对 URL，
 *     可在 GitHub Pages `/lowpoly-game/audit/<id>/` 子路径下工作）；
 *   - 通过 `createAirGameBoot` 在 VirtualDocument 单树上运行原游戏整页（新 Rust ABI v2
 *     布局 + WebGL2 统一 pass 图），真实页面 DOM 只由引擎创建的唯一 `#air-canvas` 组成；
 *   - 字体度量走浏览器 Canvas 2D `measureText`（`createBrowserMetricsProvider`），
 *     字形栅格走 browser host 自带 canvas rasterizer，无需系统字体文件或 /fonts/manifest；
 *     若 scene.prebake.fontAsset 存在（构建期显式提供了宿主 TTF），则抓取 `font.faf1`
 *     并以 FontAsset 作为度量真源（此时不注入 Canvas metricsProvider）；
 *   - 预烘焙默认（Phase F R-5）：scene.prebake 存在时向 boot 传 `prebake` 描述符
 *     （rules.apr1 + keyframes.json 相对宿主页解析的绝对 URL），boot 默认 fail-closed
 *     加载且跳过 CSS 文本收集/编译；显式 `options.allowCssTextCompile: true`（或
 *     scene.allowCssTextCompile: true）走旧 CSS 文本编译回退；无 scene.prebake 的
 *     旧产物保持原 CSS 文本路径；
 *   - 实时 rAF 循环驱动，响应窗口 resize，dpr 钳制在 [1, 2]；
 *   - 对外契约：`window.__auditAdapter = { schema: 'audit-air1-adapter/1', kind: 'air1-webgl2',
 *     ready: false, renderedText: [], error: null }`；首帧成功呈现后 `ready=true` 且
 *     `document.documentElement.dataset.auditAdapterState = 'ready'`；启动失败时 `ready`
 *     保持 false、`error = { name, code, message }`、dataset 置 `'error'` 并显示极简错误文字；
 *   - `renderedText` 从 runtime diagnostics 的 `renderedRuns`（kind === 'text'）逐帧覆盖写
 *     `{ text, rect: [x, y, w, h], source: 'webgl' }`，不编造占位串；runtime 通过
 *     `BrowserHost.publishDiagnostics` 发布 `window.__audit` 诊断快照。
 *
 * 浏览器模块：零 `node:` 导入、无第三方依赖；浏览器能力经注入的 `window`/`document`
 * 与 `createBrowserEnvFromPage` 构造的 env 取得，纯函数可在 Node 单测中直接导入验证。
 */

import { createAirGameBoot } from '../../../src/air-web-boot/index.mjs';
import { createBrowserHost } from '../../../src/air-platform/browser-host.mjs';
import { createBrowserMetricsProvider } from '../../../src/air-platform/browser-font-metrics.mjs';
import { createBrowserEnvFromPage, evaluateGameScript } from '../../air-sample-runner/browser-boot.mjs';

export const ADAPTER_SCHEMA = 'audit-air1-adapter/1';
export const ADAPTER_KIND = 'air1-webgl2';
export const ADAPTER_STATE_DATASET_KEY = 'auditAdapterState';
export const ADAPTER_ERROR_ELEMENT_ID = 'air-adapter-error';
export const MIN_ADAPTER_DPR = 1;
export const MAX_ADAPTER_DPR = 2;
export const FALLBACK_VIEWPORT = Object.freeze({ width: 1280, height: 720, dpr: 1 });
export const LAYOUT_WASM_REL_PATH = 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm';
export const SHAPER_WASM_REL_PATH = 'crates/audit-font-shaper/dist/audit_font_shaper.wasm';

function adapterError(code, message, cause) {
  const err = new Error(message);
  err.name = 'AirAdapterError';
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

export function createAdapterState() {
  return {
    schema: ADAPTER_SCHEMA,
    kind: ADAPTER_KIND,
    ready: false,
    renderedText: [],
    error: null,
  };
}

/**
 * 解析 scene.prebake（Phase F R-5）为 boot 选项：rules/keyframes 相对宿主页 URL
 * 解析为绝对 URL；`allowCssTextCompile: true`（显式 options 或 scene 字段）保留
 * 旧 CSS 文本编译回退。无 scene.prebake 时返回 prebake=null（旧产物兼容）。
 */
export function resolveAdapterPrebakeBootOptions(config = {}, options = {}, pageHref = null) {
  const cfg = config && typeof config === 'object' ? config : {};
  const opts = options && typeof options === 'object' ? options : {};
  const allowCssTextCompile = opts.allowCssTextCompile === true || cfg.allowCssTextCompile === true;
  const pb = cfg.prebake && typeof cfg.prebake === 'object' && !Array.isArray(cfg.prebake) ? cfg.prebake : null;
  const result = { allowCssTextCompile, prebake: null, fontAssetUrl: null, fontAssetFamily: null };
  if (!pb) return result;
  const base = typeof pageHref === 'string' && pageHref.length > 0 ? pageHref : 'http://localhost/index.html';
  const resolveRel = (value, label) => {
    if (typeof value !== 'string' || value.trim() === '') return null;
    try {
      return new URL(value.trim(), base).href;
    } catch (err) {
      throw adapterError('ADAPTER_INVALID_PREBAKE', `无效的预烘焙资源路径（${label}）：${String(value)}`, err);
    }
  };
  const rulesUrl = resolveRel(pb.rules, 'prebake.rules');
  const keyframesUrl = resolveRel(pb.keyframes, 'prebake.keyframes');
  if (rulesUrl || keyframesUrl) {
    result.prebake = {};
    if (rulesUrl) result.prebake.rulesUrl = rulesUrl;
    if (keyframesUrl) result.prebake.keyframesUrl = keyframesUrl;
  }
  if (pb.fontAsset && typeof pb.fontAsset === 'object' && !Array.isArray(pb.fontAsset)) {
    result.fontAssetUrl = resolveRel(pb.fontAsset.file, 'prebake.fontAsset.file');
    result.fontAssetFamily = typeof pb.fontAsset.family === 'string' && pb.fontAsset.family.trim() !== ''
      ? pb.fontAsset.family.trim()
      : null;
  }
  return result;
}

export function clampDpr(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(MAX_ADAPTER_DPR, Math.max(MIN_ADAPTER_DPR, n));
}

export function clampViewport(viewport) {
  const raw = viewport && typeof viewport === 'object' ? viewport : {};
  const widthRaw = Number(raw.width);
  const heightRaw = Number(raw.height);
  const width = Number.isFinite(widthRaw) && widthRaw > 0 ? Math.round(widthRaw) : FALLBACK_VIEWPORT.width;
  const height = Number.isFinite(heightRaw) && heightRaw > 0 ? Math.round(heightRaw) : FALLBACK_VIEWPORT.height;
  return { width: Math.max(1, width), height: Math.max(1, height), dpr: clampDpr(raw.dpr) };
}

/**
 * 从 runtime diagnostics 快照的 `renderedRuns` 提取最终绘制文字真值。
 * 仅接受 `{ kind: 'text', text, rect: [x,y,w,h] }` 且数值有限的条目；没有则返回 []。
 */
export function extractRenderedText(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const runs = snapshot.renderedRuns;
  if (!Array.isArray(runs)) return [];
  const out = [];
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    if (!run || typeof run !== 'object') continue;
    if (run.kind !== 'text') continue;
    if (typeof run.text !== 'string' || run.text.length === 0 || run.text.trim().length === 0) continue;
    const rect = run.rect;
    if (!Array.isArray(rect) || rect.length !== 4) continue;
    const x = Number(rect[0]);
    const y = Number(rect[1]);
    const w = Number(rect[2]);
    const h = Number(rect[3]);
    if (![x, y, w, h].every((v) => Number.isFinite(v))) continue;
    out.push({ text: run.text, rect: [x, y, w, h], source: 'webgl' });
  }
  return out;
}

export function resolveAdapterBaseUrl(locationHref, value) {
  const baseHref = typeof locationHref === 'string' && locationHref.length > 0 ? locationHref : 'http://localhost/';
  let url;
  try {
    url = new URL(String(value), baseHref);
  } catch (err) {
    throw adapterError('ADAPTER_INVALID_URL', `无效的适配资源基址：${String(value)}`, err);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

export function normalizeAdapterEntry(value) {
  const raw = String(value === undefined || value === null || value === '' ? 'index.html' : value)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
  if (!raw || raw.startsWith('/') || raw.includes('://') || raw.split('/').includes('..')) {
    throw adapterError('ADAPTER_INVALID_ENTRY', `非法入口路径：${JSON.stringify(value)}`);
  }
  return raw;
}

function readWindowFetch(win) {
  if (win && typeof win.fetch === 'function') return (url, init) => win.fetch(url, init);
  if (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function') {
    return (url, init) => globalThis.fetch(url, init);
  }
  return null;
}

function unwrapBinaryPayload(payload, url, code) {
  if (payload instanceof Uint8Array) return payload;
  if (typeof ArrayBuffer !== 'undefined' && payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (payload && typeof payload === 'object' && ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (Array.isArray(payload)) return Uint8Array.from(payload, (b) => Number(b) & 0xff);
  throw adapterError(code, `资源返回的非二进制数据：${url}`);
}

async function fetchEngineBytes(env, url, code) {
  if (!env || typeof env.fetch !== 'function') {
    throw adapterError(code, `缺少 fetch 能力，无法读取引擎资源：${url}`);
  }
  let res;
  try {
    res = await env.fetch(url);
  } catch (err) {
    throw adapterError(code, `引擎资源读取失败：${url}（${err && err.message ? err.message : String(err)}）`, err);
  }
  if (!res) throw adapterError(code, `引擎资源无响应：${url}`);
  if (res.ok === false || (typeof res.status === 'number' && res.status >= 400)) {
    throw adapterError(code, `引擎资源读取失败（${res.status}）：${url}`);
  }
  let bytes;
  try {
    if (typeof res.arrayBuffer === 'function') bytes = new Uint8Array(await res.arrayBuffer());
    else bytes = unwrapBinaryPayload(res, url, code);
  } catch (err) {
    if (err && err.code) throw err;
    throw adapterError(code, `引擎资源读取失败：${url}（${err && err.message ? err.message : String(err)}）`, err);
  }
  if (!bytes || bytes.byteLength === 0) throw adapterError(code, `引擎资源为空：${url}`);
  return bytes;
}

async function fetchGameHtml(env, url) {
  if (!env || typeof env.fetch !== 'function') {
    throw adapterError('GAME_ENTRY_FETCH_FAILED', `缺少 fetch 能力，无法读取游戏入口：${url}`);
  }
  let res;
  try {
    res = await env.fetch(url);
  } catch (err) {
    throw adapterError('GAME_ENTRY_FETCH_FAILED', `游戏入口读取失败：${url}（${err && err.message ? err.message : String(err)}）`, err);
  }
  if (!res) throw adapterError('GAME_ENTRY_FETCH_FAILED', `游戏入口无响应：${url}`);
  if (res.ok === false || (typeof res.status === 'number' && res.status >= 400)) {
    throw adapterError('GAME_ENTRY_FETCH_FAILED', `游戏入口读取失败（${res.status}）：${url}`);
  }
  let text;
  try {
    text = typeof res.text === 'function' ? await res.text() : String(res);
  } catch (err) {
    throw adapterError('GAME_ENTRY_FETCH_FAILED', `游戏入口读取失败：${url}（${err && err.message ? err.message : String(err)}）`, err);
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw adapterError('GAME_ENTRY_EMPTY', `游戏入口内容为空：${url}`);
  }
  return text;
}

/**
 * 保护共享 WebGL2 上下文不被游戏探针显式丢上下文。
 *
 * air-canvas-host 把页内所有 `canvas.getContext('webgl2')`（含游离探针）统一路由到
 * 共享主上下文。random-dice 的 `probeSoftwareRenderer()` 在临时 canvas 上取共享上下文
 * 后调用 `WEBGL_lose_context.loseContext()` 做清理，会把主上下文一并丢失，导致主渲染器
 * 与 AIR1 assembly 均拿不到可用 WebGL2。这里在宿主侧把 `getExtension('WEBGL_lose_context')`
 * 返回对象的 `loseContext()` 变为 no-op（`restoreContext` 与其余扩展原样透传），
 * 让探针逻辑继续工作而不伤害共享上下文。
 */
export function protectSharedWebGLContext(gl) {
  if (!gl || typeof gl !== 'object') return gl;
  try {
    if (gl.__airAdapterProtectedGetExtension === true) return gl;
  } catch {
    // fall through to best-effort patch
  }
  let originalGetExtension;
  try {
    originalGetExtension = gl.getExtension;
  } catch {
    return gl;
  }
  if (typeof originalGetExtension !== 'function') return gl;
  const boundGetExtension = originalGetExtension.bind(gl);
  const loseProxies = new WeakMap();
  const protectedExtension = (ext) => {
    if (!ext || typeof ext !== 'object' || typeof ext.loseContext !== 'function') return ext;
    let proxy = loseProxies.get(ext);
    if (proxy) return proxy;
    proxy = new Proxy(ext, {
      get(target, prop) {
        if (prop === 'loseContext') return () => {};
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    loseProxies.set(ext, proxy);
    return proxy;
  };
  const patchedGetExtension = function getExtension(name) {
    const ext = boundGetExtension(name);
    if (name === 'WEBGL_lose_context') return protectedExtension(ext);
    return ext;
  };
  try {
    Object.defineProperty(gl, 'getExtension', {
      value: patchedGetExtension,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(gl, '__airAdapterProtectedGetExtension', {
      value: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    try {
      gl.getExtension = patchedGetExtension;
    } catch {
      // immutable context object: leave untouched
    }
  }
  return gl;
}

/**
 * 包装 BrowserHost：钳制视口 dpr（resize 与首帧一致），并在每次诊断发布时回调。
 * 只委托 13 个平台契约方法 + 宿主附加方法，避免外部宿主实现差异。
 */
export function wrapAdapterHost(baseHost, hooks = {}) {
  if (!baseHost || typeof baseHost !== 'object') throw new TypeError('wrapAdapterHost requires baseHost');
  const fallbackViewport = () => {
    try {
      const vp = baseHost.getViewport();
      if (vp && typeof vp === 'object') return clampViewport(vp);
    } catch {
      // fall through
    }
    return { ...FALLBACK_VIEWPORT };
  };
  const host = {
    getScreenCanvas: () => baseHost.getScreenCanvas(),
    getWebGL2Context: (...args) => protectSharedWebGLContext(baseHost.getWebGL2Context(...args)),
    getViewport: () => fallbackViewport(),
    now: () => baseHost.now(),
    requestFrame: (cb) => baseHost.requestFrame(cb),
    cancelFrame: (handle) => baseHost.cancelFrame(handle),
    loadFont: (family, bytes) => baseHost.loadFont(family, bytes),
    rasterizeGlyph: (codePoint, font) => baseHost.rasterizeGlyph(codePoint, font),
    decodeImage: (input) => baseHost.decodeImage(input),
    fetchBytes: (url) => baseHost.fetchBytes(url),
    onInput: (cb) => baseHost.onInput(cb),
    onResize: (cb) => baseHost.onResize((pushed) => {
      const normalized = pushed && typeof pushed === 'object'
        ? clampViewport(pushed)
        : fallbackViewport();
      return cb(normalized);
    }),
    createDocumentShim: (factory) => baseHost.createDocumentShim(factory),
    getContextAttributes: () => (typeof baseHost.getContextAttributes === 'function' ? baseHost.getContextAttributes() : null),
    getMediaState: () => (typeof baseHost.getMediaState === 'function' ? baseHost.getMediaState() : null),
    onMediaChange: (cb) => (typeof baseHost.onMediaChange === 'function' ? baseHost.onMediaChange(cb) : () => {}),
    matchMedia: (query) => (typeof baseHost.matchMedia === 'function' ? baseHost.matchMedia(query) : null),
    publishDiagnostics: (snapshot) => {
      const result = baseHost.publishDiagnostics(snapshot);
      if (typeof hooks.onSnapshot === 'function') {
        try {
          hooks.onSnapshot(snapshot);
        } catch {
          // diagnostics side hook must never break publishing
        }
      }
      return result;
    },
    readDiagnostics: () => baseHost.readDiagnostics(),
    dispose: () => baseHost.dispose(),
  };
  return host;
}

function normalizeAdapterError(err) {
  const source = err && typeof err === 'object' ? err : { message: String(err) };
  const name = typeof source.name === 'string' && source.name ? source.name : 'Error';
  const rawCode = source.code !== undefined && source.code !== null
    ? source.code
    : (source.errorCode !== undefined && source.errorCode !== null ? source.errorCode : null);
  const code = rawCode !== null && rawCode !== undefined ? String(rawCode) : null;
  const messageRaw = typeof source.message === 'string' && source.message
    ? source.message
    : String(err);
  return { name, code, message: messageRaw.slice(0, 2000) };
}

function setAdapterDataset(doc, value) {
  try {
    const root = doc && doc.documentElement;
    if (root && root.dataset) root.dataset[ADAPTER_STATE_DATASET_KEY] = value;
  } catch {
    // dataset may be unavailable on stub documents
  }
}

function showAdapterError(doc, errorInfo) {
  if (!doc || typeof doc.createElement !== 'function') return;
  try {
    let host = doc.body;
    if (!host) host = doc.documentElement;
    if (!host || typeof host.appendChild !== 'function') return;
    let el = typeof doc.getElementById === 'function' ? doc.getElementById(ADAPTER_ERROR_ELEMENT_ID) : null;
    if (!el) {
      el = doc.createElement('div');
      el.id = ADAPTER_ERROR_ELEMENT_ID;
      if (typeof el.setAttribute === 'function') el.setAttribute('role', 'alert');
      host.appendChild(el);
    }
    if (el.style && typeof el.style === 'object') {
      el.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:2147483647',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'margin:0',
        'padding:24px',
        'background:#05080f',
        'color:#f2f5fb',
        'font:14px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace',
        'white-space:pre-wrap',
        'word-break:break-word',
        'text-align:center',
      ].join(';');
    }
    const codeText = errorInfo.code ? ` [${errorInfo.code}]` : '';
    el.textContent = `AIR1 适配启动失败${codeText}：${errorInfo.message}`;
  } catch {
    // minimal error hint is best-effort; adapter state fields remain authoritative
  }
}

/**
 * 启动 AIR1 浏览器适配宿主页。永不 reject：失败写入 `__auditAdapter.error` 并返回状态对象。
 *
 * @param {object} config scene.json 形状配置（gameId/entry/engineBase/gameBase/mode）
 * @param {object} [options] `{ window?, document? }`（测试注入；浏览器默认 globalThis）
 */
export async function bootAirAdapter(config = {}, options = {}) {
  const win = options.window || (typeof globalThis !== 'undefined' ? globalThis : null);
  const doc = options.document || (win && win.document) || null;
  const adapter = createAdapterState();
  if (win && typeof win === 'object') win.__auditAdapter = adapter;

  let baseHost = null;
  let boot = null;
  let metricsProvider = null;
  let failed = false;
  let readyMarked = false;
  let checkScheduled = false;
  let failureInfo = null;
  const hostHooks = { onSnapshot: null };

  const failAdapter = (err) => {
    if (readyMarked || failed) return adapter;
    failed = true;
    const info = normalizeAdapterError(err);
    failureInfo = info;
    adapter.ready = false;
    adapter.error = info;
    setAdapterDataset(doc, 'error');
    showAdapterError(doc, info);
    return adapter;
  };

  const syncRenderedTextFromBoot = () => {
    if (!boot) return;
    try {
      const handle = boot.runtimeHandle;
      const snapshot = handle && typeof handle.diagnostics === 'function' ? handle.diagnostics() : null;
      if (snapshot && Array.isArray(snapshot.renderedRuns)) {
        adapter.renderedText = extractRenderedText(snapshot);
      }
    } catch {
      // keep the last published rendered text
    }
  };

  const markReady = () => {
    if (readyMarked || failed) return;
    syncRenderedTextFromBoot();
    readyMarked = true;
    adapter.ready = true;
    adapter.error = null;
    setAdapterDataset(doc, 'ready');
    try {
      if (win && typeof win.dispatchEvent === 'function' && typeof win.CustomEvent === 'function') {
        win.dispatchEvent(new win.CustomEvent('audit-adapter-ready'));
      }
    } catch {
      // optional event
    }
  };

  const checkState = () => {
    if (readyMarked || failed || !boot) return;
    const last = boot.lastFrame;
    if (last && typeof last === 'object') {
      if (last.error) {
        failAdapter({ name: 'AirWebBootError', code: last.code || null, message: String(last.error) });
        return;
      }
      if (last.rendered === true) {
        markReady();
        return;
      }
    }
    const errors = Array.isArray(boot.errors) ? boot.errors : [];
    for (let i = 0; i < errors.length; i += 1) {
      const entry = errors[i];
      if (!entry || typeof entry !== 'object') continue;
      if (entry.phase === 'loop' || entry.phase === 'frame') {
        failAdapter({ name: 'AirWebBootError', code: entry.code || null, message: String(entry.message || 'frame failed') });
        return;
      }
    }
  };

  function scheduleCheck() {
    if (checkScheduled || readyMarked || failed) return;
    checkScheduled = true;
    const raf = win && typeof win.requestAnimationFrame === 'function'
      ? win.requestAnimationFrame.bind(win)
      : (cb) => setTimeout(cb, 16);
    raf(() => {
      checkScheduled = false;
      if (readyMarked || failed) return;
      checkState();
      if (!readyMarked && !failed) {
        syncRenderedTextFromBoot();
        scheduleCheck();
      }
    });
  }

  try {
    if (!doc || typeof doc.createElement !== 'function') {
      throw adapterError('ADAPTER_NO_DOCUMENT', '适配宿主缺少真实 document');
    }
    if (!win || !win.location) {
      throw adapterError('ADAPTER_NO_WINDOW', '适配宿主缺少 window.location');
    }
    const engineBaseUrl = resolveAdapterBaseUrl(win.location.href, config.engineBase || '../__engine/');
    const gameBaseUrl = resolveAdapterBaseUrl(win.location.href, config.gameBase || './game/');
    const entry = normalizeAdapterEntry(config.entry);
    const entryUrl = new URL(entry, gameBaseUrl).href;
    const shaperUrl = new URL(SHAPER_WASM_REL_PATH, engineBaseUrl).href;
    const layoutWasmUrl = new URL(LAYOUT_WASM_REL_PATH, engineBaseUrl).href;

    let env;
    try {
      env = createBrowserEnvFromPage(win, gameBaseUrl);
    } catch (err) {
      throw adapterError('ADAPTER_ENV_FAILED', `浏览器宿主环境构造失败：${err && err.message ? err.message : String(err)}`, err);
    }
    // 生产页面的全屏自适应依赖真实 window resize 事件；禁用 ResizeObserver 分支，
    // 让 BrowserHost.onResize 走 window.addEventListener('resize')（canvas 尺寸由 boot 固定 px）。
    try {
      delete env.ResizeObserver;
    } catch {
      env.ResizeObserver = undefined;
    }

    const prebakeBoot = resolveAdapterPrebakeBootOptions(config, options, win.location.href);
    const [shaperWasmBytes, html, fontAssetBytes] = await Promise.all([
      fetchEngineBytes(env, shaperUrl, 'FONT_SHAPER_WASM_FETCH_FAILED'),
      fetchGameHtml(env, entryUrl),
      prebakeBoot.fontAssetUrl
        ? fetchEngineBytes(env, prebakeBoot.fontAssetUrl, 'ADAPTER_FONT_ASSET_FETCH_FAILED')
        : Promise.resolve(null),
    ]);

    if (!fontAssetBytes) metricsProvider = createBrowserMetricsProvider({ document: doc, globals: win });
    baseHost = createBrowserHost(env, { contextAttributes: { preserveDrawingBuffer: true } });
    const host = wrapAdapterHost(baseHost, hostHooks);
    const evaluator = (code, winRef, meta) => evaluateGameScript(code, winRef, meta, {
      ambient: win,
      baseUrl: gameBaseUrl,
    });

    const bootOptions = {
      html,
      evaluator,
      audio: true,
    };
    if (prebakeBoot.allowCssTextCompile) bootOptions.allowCssTextCompile = true;
    if (prebakeBoot.prebake) bootOptions.prebake = prebakeBoot.prebake;
    if (fontAssetBytes) {
      bootOptions.fontAsset = fontAssetBytes;
      if (prebakeBoot.fontAssetFamily) bootOptions.fontAssetFamily = prebakeBoot.fontAssetFamily;
    } else {
      bootOptions.metricsProvider = metricsProvider;
    }

    boot = createAirGameBoot({
      env,
      host,
      baseUrl: gameBaseUrl,
      shaperWasmBytes,
      layoutWasmUrl,
      options: bootOptions,
    });

    hostHooks.onSnapshot = (snapshot) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      if (Array.isArray(snapshot.renderedRuns)) {
        adapter.renderedText = extractRenderedText(snapshot);
      }
      if (!readyMarked && !failed) scheduleCheck();
    };

    await boot.init();
    await boot.start();
    syncRenderedTextFromBoot();
    checkState();
    if (!readyMarked && !failed) scheduleCheck();
    return adapter;
  } catch (err) {
    failAdapter(err);
    return adapter;
  }
}
