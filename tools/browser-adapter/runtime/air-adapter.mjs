/**
 * AIR1 静态浏览器适配宿主运行时（终态引擎，无 DOM 覆盖层）。
 *
 * 由 `<out-root>/<id>/index.html` 的模块脚本调用 `bootAirAdapter(config)` 启动：
 *   - 以 `./game/` 作为 baseUrl、`../__engine/` 作为共享引擎资产根（全部相对 URL，
 *     可在 GitHub Pages `/lowpoly-game/audit/<id>/` 子路径下工作）；
 *   - 通过 `createAirGameBoot` 在 VirtualDocument 单树上运行原游戏整页（统一核心
 *     ABI v5 布局 + WebGL2 统一 pass 图），真实页面 DOM 只由引擎创建的唯一
 *     `#air-canvas` 组成；
 *   - wasm 源只有统一持久核心 ABI v5 `audit_core.wasm`（`../__engine/crates/audit-core/
 *     dist/audit_core.wasm`，plain 优先、失败后回退 `.wasm.br`）：经 core-loader 校验/
 *     实例化得到 `{ exports, memory, capabilities }` handle，以 `unifiedCore` 交给
 *     `createAirGameBoot` 并转发装配层（layout/font/render 能力由同一核心提供）；
 *     `config.legacyWasm`／`options.legacyWasm` 的任何非 false 取值 fail-closed
 *     （`ADAPTER_LEGACY_WASM_RETIRED`）；
 *   - 字体度量唯一真源是构建期烘焙的 FontAsset：scene.prebake.fontAsset 指向 `font.faf1`，
 *     启动时抓取字节并以 FontAsset 注入 boot（FAF1 v2 authority）；可选非默认 `weight`
 *     （1..1000，缺省 400）在预烘焙 FontAsset / 回退条目上透传为描述符 `weight` 字段，供
 *     按字重匹配 face 的运行时选择对应烘焙字重；可选
 *     `scene.prebake.fallbackFontAssets` 是有序缺失字形回退链（`font-fallback-<n>.faf1`），
 *     启动时逐项抓取并以 `bootOptions.fontAssets` 数组注入 boot：条目带预烘焙 family /
 *     monospace / 非默认 weight 绑定时以 `{ family?, monospace?, weight?, bytes }` 描述符注入
 *     （font-engine 家族/字重匹配与 generic monospace 解析），无绑定时保持原始 FAF1 字节流；
 *     任一预烘焙回退资产抓取失败即 fail-closed（`ADAPTER_FONT_ASSET_FETCH_FAILED`）；
 *     字形栅格走 browser host
 *     自带 canvas rasterizer，无需系统字体文件或 /fonts/manifest。缺少预烘焙 FontAsset 的
 *     产物启动即 fail-closed（`ADAPTER_FONT_ASSET_REQUIRED`），不再回退到 Canvas
 *     `measureText` 度量提供器；
 *   - 预烘焙终态：scene.prebake 存在时向 boot 传 `prebake` 描述符（rules.apr1 +
 *     keyframes.json 相对宿主页解析的绝对 URL），boot 始终 fail-closed 加载预烘焙
 *     产物并跳过 CSS 文本收集/编译；`allowCssTextCompile` 已退役，adapter 对显式传入
 *     该旧字段的 opts/scene 配置直接 fail-closed（`ADAPTER_LEGACY_CSS_COMPILE_RETIRED`），
 *     不再向 boot 转发；缺 scene.prebake 的产物在 boot 阶段同样 fail-closed；
 *   - 实时 rAF 循环驱动，响应窗口 resize，dpr 钳制在 [1, 2]；
 *   - 对外契约：`window.__auditAdapter = { schema: 'audit-air1-adapter/1', kind: 'air1-webgl2',
 *     ready: false, renderedText: [], error: null }`；首帧成功呈现后 `ready=true` 且
 *     `document.documentElement.dataset.auditAdapterState = 'ready'`；启动失败时 `ready`
 *     保持 false、`error = { name, code, message }`、dataset 置 `'error'` 并显示极简错误文字；
 *   - `renderedText` 是惰性 getter：外部读取时从最近一次已发布的 runtime diagnostics
 *     快照的 `renderedRuns`（kind === 'text'）即时提取 `{ text, rect: [x, y, w, h], source: 'webgl' }`，
 *     不编造占位串；runtime 通过 `BrowserHost.publishDiagnostics` 发布 `window.__audit` 诊断快照。
 *
 * 浏览器模块：零 `node:` 导入、无第三方依赖；浏览器能力经注入的 `window`/`document`
 * 与 `createBrowserEnvFromPage` 构造的 env 取得，纯函数可在 Node 单测中直接导入验证。
 */

import { createAirGameBoot } from '../../../src/air-web-boot/boot.mjs';
import { decompressWasmBr, wasmBrUrl } from '../../../src/air-web-boot/resources.mjs';
import { loadCoreWasmAsync } from '../../../src/air-kernel-core/core-loader.mjs';
import { createBrowserHost } from '../../../src/air-platform/browser-host.mjs';
import { createBrowserEnvFromPage, evaluateGameScript } from '../../air-sample-runner/browser-boot.mjs';

export const ADAPTER_SCHEMA = 'audit-air1-adapter/1';
export const ADAPTER_KIND = 'air1-webgl2';
export const ADAPTER_STATE_DATASET_KEY = 'auditAdapterState';
export const ADAPTER_ERROR_ELEMENT_ID = 'air-adapter-error';
export const MIN_ADAPTER_DPR = 1;
export const MAX_ADAPTER_DPR = 2;
export const FALLBACK_VIEWPORT = Object.freeze({ width: 1280, height: 720, dpr: 1 });
export const CORE_WASM_REL_PATH = 'crates/audit-core/dist/audit_core.wasm';

/** 统一核心 ABI v5：abi 5 + 完整 0x7ffffffe capability 掩码（required+known）。 */
export const CORE_ABI_VERSION = 5;
export const CORE_REQUIRED_CAPABILITIES = 0x7ffffffe;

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
 * 解析 scene.prebake 为 boot 选项：rules/keyframes 相对宿主页 URL 解析为绝对 URL。
 * 返回对象不含 `allowCssTextCompile` 键：该字段已退役，显式传入 opts/scene 的旧配置
 * 直接 fail-closed（`ADAPTER_LEGACY_CSS_COMPILE_RETIRED`）。无 scene.prebake 时返回 prebake=null。
 */
export function resolveAdapterPrebakeBootOptions(config = {}, options = {}, pageHref = null) {
  const cfg = config && typeof config === 'object' ? config : {};
  const opts = options && typeof options === 'object' ? options : {};
  if (
    opts.allowCssTextCompile
    || (cfg.allowCssTextCompile !== undefined && cfg.allowCssTextCompile !== null && cfg.allowCssTextCompile !== false)
  ) {
    throw adapterError(
      'ADAPTER_LEGACY_CSS_COMPILE_RETIRED',
      'allowCssTextCompile 已退役：运行时 CSS 文本编译已移除，请以 tools/air-compiler/bake-rules.mjs 烘焙 rules.apr1 并写入 scene.prebake',
    );
  }
  const pb = cfg.prebake && typeof cfg.prebake === 'object' && !Array.isArray(cfg.prebake) ? cfg.prebake : null;
  const result = {
    prebake: null,
    fontAssetUrl: null,
    fontAssetFamily: null,
    fallbackFontAssetUrls: [],
    fallbackFontAssetBindings: [],
  };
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
  const parsePrebakeWeight = (raw, label) => {
    if (raw === undefined || raw === null) return 400;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1000) {
      throw adapterError('ADAPTER_INVALID_PREBAKE', `无效的预烘焙字体字重（${label} 必须是 1..1000 的整数）`);
    }
    return raw;
  };
  if (pb.fontAsset && typeof pb.fontAsset === 'object' && !Array.isArray(pb.fontAsset)) {
    result.fontAssetUrl = resolveRel(pb.fontAsset.file, 'prebake.fontAsset.file');
    result.fontAssetFamily = typeof pb.fontAsset.family === 'string' && pb.fontAsset.family.trim() !== ''
      ? pb.fontAsset.family.trim()
      : null;
    const fontWeight = parsePrebakeWeight(pb.fontAsset.weight, 'prebake.fontAsset.weight');
    if (fontWeight !== 400) result.fontAssetWeight = fontWeight;
  }
  if (pb.fallbackFontAssets !== undefined && pb.fallbackFontAssets !== null) {
    if (!Array.isArray(pb.fallbackFontAssets)) {
      throw adapterError('ADAPTER_INVALID_PREBAKE', '无效的预烘焙回退字体清单（prebake.fallbackFontAssets 必须是数组）');
    }
    for (let i = 0; i < pb.fallbackFontAssets.length; i += 1) {
      const entry = pb.fallbackFontAssets[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw adapterError('ADAPTER_INVALID_PREBAKE', `无效的预烘焙回退字体条目（prebake.fallbackFontAssets[${i}] 必须是对象）`);
      }
      const url = resolveRel(entry.file, `prebake.fallbackFontAssets[${i}].file`);
      if (!url) {
        throw adapterError('ADAPTER_INVALID_PREBAKE', `无效的预烘焙回退字体路径（prebake.fallbackFontAssets[${i}].file 必须是非空字符串）`);
      }
      const fallbackWeight = parsePrebakeWeight(entry.weight, `prebake.fallbackFontAssets[${i}].weight`);
      result.fallbackFontAssetUrls.push(url);
      const binding = {
        url,
        family: typeof entry.family === 'string' && entry.family.trim() !== '' ? entry.family.trim() : null,
        monospace: entry.monospace === true,
      };
      if (fallbackWeight !== 400) binding.weight = fallbackWeight;
      result.fallbackFontAssetBindings.push(binding);
    }
  }
  return result;
}

/**
 * 独立 font-shaper/layout-kernel 双 wasm 路径已退役；scene.legacyWasm 或显式
 * options.legacyWasm 的任何非 false 取值都 fail-closed（统一持久核心
 * audit_core.wasm 是唯一 wasm 源，绝不静默降级或抓取独立内核 dist）。
 */
export function assertNoLegacyAdapterWasm(config = {}, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const opts = options && typeof options === 'object' ? options : {};
  for (const [label, raw] of [['config.legacyWasm', cfg.legacyWasm], ['options.legacyWasm', opts.legacyWasm]]) {
    if (raw === undefined || raw === null || raw === false) continue;
    throw adapterError(
      'ADAPTER_LEGACY_WASM_RETIRED',
      `${label} 已退役：统一持久核心 audit_core.wasm 是唯一 wasm 源`,
    );
  }
}

export function resolveAdapterWasmUrls(engineBaseUrl) {
  const base = typeof engineBaseUrl === 'string' && engineBaseUrl.length > 0 ? engineBaseUrl : 'http://localhost/';
  const coreUrl = new URL(CORE_WASM_REL_PATH, base).href;
  return { coreUrl, coreBrUrl: wasmBrUrl(coreUrl) };
}

function resolvePrefetchHolder(options) {
  const holders = [];
  if (options && options.window && (typeof options.window === 'object' || typeof options.window === 'function')) {
    holders.push(options.window);
  }
  if (typeof globalThis !== 'undefined' && !holders.includes(globalThis)) holders.push(globalThis);
  return holders;
}

function takePrefetchedPlainWasmPromise(plainUrl, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const baseHref = opts.baseHref
    || (typeof document !== 'undefined' && document.baseURI)
    || (typeof location !== 'undefined' && location.href)
    || undefined;
  const holders = resolvePrefetchHolder(opts);
  for (const holder of holders) {
    let pre = null;
    try {
      pre = holder.__auditWasmPre;
    } catch {
      continue;
    }
    if (!pre || typeof pre !== 'object' || pre.consumed || !pre.promise) continue;
    let plainHref = null;
    let preHref = null;
    try {
      plainHref = new URL(plainUrl, baseHref).href;
      preHref = pre.url ? new URL(String(pre.url), baseHref).href : plainHref;
    } catch {
      continue;
    }
    if (plainHref !== preHref) continue;
    try {
      pre.consumed = true;
    } catch {
      // 冻结对象不阻断消费；以清空挂载引用作为一次性防护
    }
    for (const h of holders) {
      try {
        if (h.__auditWasmPre === pre) h.__auditWasmPre = null;
      } catch {
        // 只读宿主属性不阻断消费
      }
    }
    return Promise.resolve(pre.promise).catch(() => null);
  }
  return null;
}

function toUint8ArrayView(bufferLike) {
  if (ArrayBuffer.isView(bufferLike)) {
    return new Uint8Array(bufferLike.buffer, bufferLike.byteOffset, bufferLike.byteLength);
  }
  return new Uint8Array(bufferLike);
}

/**
 * 读取统一核心 wasm：plain `.wasm` 优先；命中 t=0 经典脚本挂载的 `__auditWasmPre`
 * （URL 完全一致且未消费）时直接复用其预取字节，不重复发起 plain 请求；预取失败
 * 或 resolve null 时回退正常 plain fetch，再失败时在有空闲 brotli 解压器（注入的
 * decompressBrotli/decompressBr 或 DecompressionStream）时才探测 `.wasm.br` 孪生。
 * 两类失败都以 AirAdapterError 明确错误码 fail-closed。
 */
export async function fetchAdapterCoreWasmBytes(env, coreUrl, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const plainUrl = String(coreUrl);
  let plainBytes = null;
  let plainError = null;
  const prePromise = takePrefetchedPlainWasmPromise(plainUrl, opts);
  if (prePromise) {
    try {
      const preBuffer = await prePromise;
      if (preBuffer) plainBytes = toUint8ArrayView(preBuffer);
      if (plainBytes && plainBytes.byteLength === 0) plainBytes = null;
    } catch (err) {
      plainBytes = null;
      plainError = err;
    }
  }
  if (!plainBytes) {
    try {
      plainBytes = await fetchEngineBytes(env, plainUrl, 'ADAPTER_CORE_WASM_FETCH_FAILED');
    } catch (err) {
      plainError = err;
    }
  }
  if (plainBytes) {
    return {
      bytes: plainBytes,
      source: 'plain',
      url: plainUrl,
      compressedBytes: plainBytes.byteLength,
      decompressedBytes: plainBytes.byteLength,
    };
  }
  const brUrl = wasmBrUrl(plainUrl);
  const decompressBrotli = typeof opts.decompressBrotli === 'function'
    ? opts.decompressBrotli
    : (typeof opts.decompressBr === 'function' ? opts.decompressBr : null);
  const DecompressionStream = typeof opts.DecompressionStream === 'function' ? opts.DecompressionStream : null;
  if (!brUrl || (!decompressBrotli && !DecompressionStream)) {
    throw adapterError(
      'ADAPTER_CORE_WASM_FETCH_FAILED',
      `统一核心 wasm 读取失败：${plainUrl}（.wasm.br 回退不可用：缺少 brotli 解压器）`,
      plainError,
    );
  }
  let compressed;
  try {
    compressed = await fetchEngineBytes(env, brUrl, 'ADAPTER_CORE_WASM_FETCH_FAILED');
  } catch (brError) {
    throw adapterError(
      'ADAPTER_CORE_WASM_FETCH_FAILED',
      `统一核心 wasm 读取失败（plain 与 .wasm.br 均失败）：${plainUrl}`,
      brError,
    );
  }
  let bytes;
  try {
    bytes = await decompressWasmBr(compressed, {
      decompressBrotli: decompressBrotli || undefined,
      DecompressionStream: DecompressionStream || undefined,
    });
  } catch (err) {
    throw adapterError(
      'ADAPTER_CORE_WASM_BR_DECOMPRESS_FAILED',
      `统一核心 .wasm.br 解压失败：${brUrl}（${err && err.message ? err.message : String(err)}）`,
      err,
    );
  }
  return {
    bytes,
    source: 'br',
    url: brUrl,
    compressedBytes: compressed.byteLength,
    decompressedBytes: bytes.byteLength,
  };
}

/** 经 core-loader 校验并实例化统一核心，返回 `{ exports, memory, capabilities }` handle。 */
export async function loadAdapterCoreWasm(wasmBytes) {
  let handle;
  try {
    handle = await loadCoreWasmAsync({ wasmBytes, abi: CORE_ABI_VERSION });
  } catch (err) {
    throw adapterError(
      'ADAPTER_CORE_WASM_LOAD_FAILED',
      `统一核心 audit_core.wasm 加载/校验失败：${err && err.message ? err.message : String(err)}`,
      err,
    );
  }
  if (!handle || typeof handle !== 'object' || !handle.exports || typeof handle.exports !== 'object') {
    throw adapterError('ADAPTER_CORE_WASM_LOAD_FAILED', '统一核心加载结果不是有效 handle（缺少 exports）');
  }
  const capabilities = handle.capabilities >>> 0;
  if ((capabilities & CORE_REQUIRED_CAPABILITIES) !== CORE_REQUIRED_CAPABILITIES) {
    throw adapterError(
      'ADAPTER_CORE_WASM_LOAD_FAILED',
      `统一核心 capabilities 0x${capabilities.toString(16)} 不满足 ABI v5 契约（需要 0x${CORE_REQUIRED_CAPABILITIES.toString(16)}）`,
    );
  }
  return handle;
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

const NON_WS_RE = /[^\s]/;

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
    if (typeof run.text !== 'string' || run.text.length === 0 || !NON_WS_RE.test(run.text)) continue;
    const rect = run.rect;
    if (!Array.isArray(rect) || rect.length !== 4) continue;
    const x = Number(rect[0]);
    const y = Number(rect[1]);
    const w = Number(rect[2]);
    const h = Number(rect[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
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

let adapterUtf8Decoder = null;
function decodeAdapterUtf8(buf) {
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (typeof TextDecoder === 'function') {
    if (!adapterUtf8Decoder) adapterUtf8Decoder = new TextDecoder('utf-8');
    return adapterUtf8Decoder.decode(view);
  }
  let out = '';
  for (let i = 0; i < view.length; i += 1) {
    let cp = view[i];
    if (cp >= 0xc2 && cp <= 0xdf && i + 1 < view.length) {
      cp = ((cp & 0x1f) << 6) | (view[i + 1] & 0x3f);
      i += 1;
    } else if (cp >= 0xe0 && cp <= 0xef && i + 2 < view.length) {
      cp = ((cp & 0x0f) << 12) | ((view[i + 1] & 0x3f) << 6) | (view[i + 2] & 0x3f);
      i += 2;
    } else if (cp >= 0xf0 && cp <= 0xf4 && i + 3 < view.length) {
      cp = ((cp & 0x07) << 18) | ((view[i + 1] & 0x3f) << 12) | ((view[i + 2] & 0x3f) << 6) | (view[i + 3] & 0x3f);
      i += 3;
    }
    out += String.fromCodePoint(cp);
  }
  return out;
}

function decodeAdapterHtmlEntities(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function readAdapterHtmlAttr(attrs, name) {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const m = re.exec(attrs || '');
  if (!m) return null;
  return decodeAdapterHtmlEntities(m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]));
}

function extractExternalModuleScriptSrcs(htmlText) {
  const srcs = [];
  const tagRe = /<script\b([^>]*?)(?:\/>|>([\s\S]*?)<\/script\s*>)/gi;
  let match;
  while ((match = tagRe.exec(htmlText)) !== null) {
    const attrs = match[1] || '';
    const rawType = readAdapterHtmlAttr(attrs, 'type');
    if (rawType === null) continue;
    const type = rawType.trim().toLowerCase().split(';', 1)[0].trim();
    if (type !== 'module') continue;
    const src = readAdapterHtmlAttr(attrs, 'src');
    if (src !== null && src.trim() !== '') srcs.push(src.trim());
  }
  return srcs;
}

function extractAdapterHtmlBaseHref(htmlText) {
  const tagRe = /<base\b([^>]*?)(?:\/>|>)/gi;
  let match;
  while ((match = tagRe.exec(htmlText)) !== null) {
    const href = readAdapterHtmlAttr(match[1] || '', 'href');
    if (href !== null && href.trim() !== '') return href.trim();
  }
  return null;
}

function deriveAdapterSidecarGameId(baseHref) {
  try {
    const pathname = new URL(baseHref).pathname;
    const marker = pathname.indexOf('/game/');
    if (marker <= 0) return null;
    const parts = pathname.slice(0, marker).split('/').filter((part) => part.length > 0);
    if (parts.length === 0) return null;
    const raw = parts[parts.length - 1];
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  } catch {
    return null;
  }
}

function createPrefetchedResponseShell(buf) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    arrayBuffer: async () => buf.slice(0),
    text: async () => decodeAdapterUtf8(buf),
    json: async () => JSON.parse(decodeAdapterUtf8(buf)),
  };
}

function createStartupAssetPrefetchBridge(env, gameBaseUrl) {
  const prefetchMap = new Map();
  const nativeFetch = env && typeof env.fetch === 'function' ? env.fetch.bind(env) : null;

  const startPrefetch = (rawUrl) => {
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '' || !nativeFetch) return null;
    let url;
    try {
      url = new URL(rawUrl, gameBaseUrl).href;
    } catch {
      return null;
    }
    if (prefetchMap.has(url)) return prefetchMap.get(url);
    const pending = Promise.resolve()
      .then(() => nativeFetch(url, { credentials: 'same-origin' }))
      .then((res) => {
        if (!res || res.ok === false || (typeof res.status === 'number' && res.status >= 400)) return null;
        if (typeof res.arrayBuffer !== 'function') return null;
        return Promise.resolve()
          .then(() => res.arrayBuffer())
          .then((buf) => {
            if (buf instanceof ArrayBuffer) return buf;
            if (ArrayBuffer.isView(buf)) return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            return null;
          }, () => null);
      }, () => null)
      .catch(() => null);
    prefetchMap.set(url, pending);
    return pending;
  };

  const cachedFetch = async (input, init) => {
    const method = init && typeof init.method === 'string' ? init.method.toUpperCase() : 'GET';
    let key = null;
    if (method === 'GET') {
      const rawInput = typeof input === 'string'
        ? input
        : (input && typeof input.url === 'string' ? input.url : null);
      if (rawInput !== null) {
        try {
          key = new URL(rawInput, gameBaseUrl).href;
        } catch {
          key = rawInput;
        }
      }
    }
    if (key !== null && prefetchMap.has(key)) {
      const pending = prefetchMap.get(key);
      prefetchMap.delete(key);
      let buf = null;
      try {
        buf = await pending;
      } catch {
        buf = null;
      }
      if (buf instanceof ArrayBuffer) return createPrefetchedResponseShell(buf);
    }
    if (!nativeFetch) {
      throw adapterError('ADAPTER_ENV_FAILED', '浏览器宿主缺少 fetch 能力');
    }
    return nativeFetch(input, init);
  };

  return { prefetchMap, startPrefetch, cachedFetch, nativeFetch };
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
  let latestSnapshot = null;
  Object.defineProperty(adapter, 'renderedText', {
    enumerable: true,
    configurable: true,
    get() {
      return latestSnapshot ? extractRenderedText(latestSnapshot) : [];
    },
  });
  if (win && typeof win === 'object') win.__auditAdapter = adapter;

  let baseHost = null;
  let boot = null;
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

  const markReady = () => {
    if (readyMarked || failed) return;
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
      if (!readyMarked && !failed) scheduleCheck();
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
    assertNoLegacyAdapterWasm(config, options);
    const wasmUrls = resolveAdapterWasmUrls(engineBaseUrl);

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
    if (!prebakeBoot.fontAssetUrl) {
      throw adapterError(
        'ADAPTER_FONT_ASSET_REQUIRED',
        '缺少预烘焙 FontAsset（scene.prebake.fontAsset → font.faf1）：浏览器适配以 FontAsset 为唯一字体度量真源，'
        + '不回退到 Canvas measureText；请以 --font 重新构建该游戏适配产物',
      );
    }
    const prefetchBridge = createStartupAssetPrefetchBridge(env, gameBaseUrl);
    const prebakeDescriptor = prebakeBoot.prebake || {};
    const rulesWarmupUrl = prebakeDescriptor.rulesUrl
      || new URL('rules.apr1', gameBaseUrl).href;
    const keyframesWarmupUrl = prebakeDescriptor.keyframesUrl
      || new URL('keyframes.json', gameBaseUrl).href;
    prefetchBridge.startPrefetch(rulesWarmupUrl);
    prefetchBridge.startPrefetch(keyframesWarmupUrl);
    const sidecarGameId = deriveAdapterSidecarGameId(gameBaseUrl);
    if (sidecarGameId) {
      try {
        const prescriptsUrl = new URL(`../../__engine/prescripts/${encodeURIComponent(sidecarGameId)}.json`, gameBaseUrl).href;
        prefetchBridge.startPrefetch(prescriptsUrl);
      } catch {
        // prescripts prefetch is best-effort; loader still fetches on demand
      }
    }
    env.fetch = prefetchBridge.cachedFetch;

    baseHost = createBrowserHost(env, { contextAttributes: { preserveDrawingBuffer: true } });
    const host = wrapAdapterHost(baseHost, hostHooks);
    try {
      const warmGl = host.getWebGL2Context();
      if (warmGl && typeof Symbol === 'function' && typeof Symbol.for === 'function') {
        const retainedBridge = globalThis[Symbol.for('air.adapter.retained-composite-prewarm')];
        if (retainedBridge && typeof retainedBridge.startRetainedCompositePrewarm === 'function') {
          retainedBridge.startRetainedCompositePrewarm(warmGl);
        } else {
          const bridge = globalThis[Symbol.for('air.adapter.parallel-warmup')];
          if (bridge && typeof bridge.startAdapterParallelProgramWarmup === 'function') {
            bridge.startAdapterParallelProgramWarmup(warmGl);
          }
        }
      }
    } catch {
      // Early GL/shader warmup is best-effort; boot.init keeps the original error path.
    }

    const decompressOptions = {
      decompressBrotli: options.decompressBrotli,
      decompressBr: options.decompressBr,
      DecompressionStream: typeof options.DecompressionStream === 'function'
        ? options.DecompressionStream
        : (win && typeof win.DecompressionStream === 'function'
          ? win.DecompressionStream
          : (env && typeof env.DecompressionStream === 'function' ? env.DecompressionStream : undefined)),
    };
    const wasmPromise = (async () => {
      const fetched = await fetchAdapterCoreWasmBytes(env, wasmUrls.coreUrl, {
        ...decompressOptions,
        window: win,
        baseHref: (doc && doc.baseURI) || (win.location && win.location.href) || undefined,
      });
      return loadAdapterCoreWasm(fetched.bytes);
    })();
    const fallbackFontAssetUrls = Array.isArray(prebakeBoot.fallbackFontAssetUrls)
      ? prebakeBoot.fallbackFontAssetUrls
      : [];
    const fallbackFontAssetBindings = Array.isArray(prebakeBoot.fallbackFontAssetBindings)
      ? prebakeBoot.fallbackFontAssetBindings
      : fallbackFontAssetUrls.map((url) => ({ url, family: null, monospace: false }));
    const htmlPromise = fetchGameHtml(env, entryUrl).then((htmlText) => {
      const baseHref = extractAdapterHtmlBaseHref(htmlText);
      let documentBase = gameBaseUrl;
      if (baseHref !== null) {
        try {
          documentBase = new URL(baseHref, gameBaseUrl).href;
        } catch {
          documentBase = gameBaseUrl;
        }
      }
      const docGameId = deriveAdapterSidecarGameId(documentBase);
      if (docGameId) {
        try {
          const docSidecarUrl = new URL(`../../__engine/prescripts/${encodeURIComponent(docGameId)}.json`, documentBase).href;
          prefetchBridge.startPrefetch(docSidecarUrl);
        } catch {
          // best-effort sidecar prefetch
        }
      }
      for (const src of extractExternalModuleScriptSrcs(htmlText)) {
        try {
          prefetchBridge.startPrefetch(new URL(src, documentBase).href);
        } catch {
          // ignore invalid script src for prefetch; original loader reports errors
        }
      }
      return htmlText;
    });
    const [wasmResult, html, fontAssetBytes, fallbackFontAssets] = await Promise.all([
      wasmPromise,
      htmlPromise,
      fetchEngineBytes(env, prebakeBoot.fontAssetUrl, 'ADAPTER_FONT_ASSET_FETCH_FAILED'),
      Promise.all(
        fallbackFontAssetUrls.map((url) => fetchEngineBytes(env, url, 'ADAPTER_FONT_ASSET_FETCH_FAILED')),
      ),
    ]);

    const evaluator = (code, winRef, meta) => evaluateGameScript(code, winRef, meta, {
      ambient: win,
      baseUrl: gameBaseUrl,
    });

    const bootOptions = {
      html,
      evaluator,
      audio: true,
    };
    if (prebakeBoot.prebake) bootOptions.prebake = prebakeBoot.prebake;
    const primaryFontWeight = Number.isInteger(prebakeBoot.fontAssetWeight) && prebakeBoot.fontAssetWeight !== 400
      ? prebakeBoot.fontAssetWeight
      : 400;
    if (primaryFontWeight !== 400) {
      bootOptions.fontAsset = { bytes: fontAssetBytes, weight: primaryFontWeight };
      if (prebakeBoot.fontAssetFamily) bootOptions.fontAsset.family = prebakeBoot.fontAssetFamily;
    } else {
      bootOptions.fontAsset = fontAssetBytes;
    }
    if (fallbackFontAssets.length > 0) {
      bootOptions.fontAssets = fallbackFontAssets.map((bytes, index) => {
        const binding = fallbackFontAssetBindings[index] || null;
        const family = binding && typeof binding.family === 'string' && binding.family !== ''
          ? binding.family
          : null;
        const monospace = Boolean(binding && binding.monospace === true);
        const weight = binding && Number.isInteger(binding.weight) && binding.weight !== 400 ? binding.weight : 400;
        if (!family && !monospace && weight === 400) return bytes;
        const descriptor = { bytes };
        if (family) descriptor.family = family;
        if (monospace) descriptor.monospace = true;
        if (weight !== 400) descriptor.weight = weight;
        return descriptor;
      });
    }
    if (prebakeBoot.fontAssetFamily) bootOptions.fontAssetFamily = prebakeBoot.fontAssetFamily;

    const bootInput = {
      env,
      host,
      baseUrl: gameBaseUrl,
      fetchBytes: (url, meta) => prefetchBridge.cachedFetch(url, meta),
      options: bootOptions,
    };
    // 统一核心 handle（layout/font/render 能力位齐全）由 boot 转发给装配层；
    // kernel 模式（默认）由 runtime 直接从 unifiedCore 解析 render-plan 核心适配器。
    bootInput.unifiedCore = wasmResult;
    boot = createAirGameBoot(bootInput);

    hostHooks.onSnapshot = (snapshot) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      latestSnapshot = snapshot;
      if (!readyMarked && !failed) scheduleCheck();
    };

    await boot.init();
    await boot.start();
    checkState();
    if (!readyMarked && !failed) scheduleCheck();
    return adapter;
  } catch (err) {
    failAdapter(err);
    return adapter;
  }
}
