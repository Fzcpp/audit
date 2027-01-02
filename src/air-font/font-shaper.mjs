/**
 * air-font 字体整形桥接层（纯 JS，浏览器 / 微信小游戏 / Node 通用）。
 *
 * 封装 audit-font-shaper Rust wasm ABI（fs_* 导出），同时实现可注入的 FontMetricsProvider 接口：
 *   - getAdvance(face, codePoint) -> px advance（number）；也支持 (codePoint, face) 参数顺序（face 可为句柄或描述）
 *   - getKern(face, leftCodePoint, rightCodePoint) -> px kern 调整量（number，可正可负）
 *   - getMetrics(face) -> { unitsPerEm, ascent, descent, lineGap, ... }（px，ascent/descent 均为正幅值）
 *
 * face 参数可以是 openFace 返回的 face 句柄、{ family, sizePx, weight, style } 字体描述，或省略（用当前默认 face）。
 * M1022 可变字体：openFace/描述的 variations（[{tag,value}]/{tag:value}/Map）或非 400 的 weight
 * 会合成为 wght 变化坐标，拼入全部度量/advance/kern 缓存键与共享 wasm 已加载三元组，
 * 并在 wasm 暴露可选 fs_set_variation 时应用；当前 pin 的 wasm 无此导出时保持默认轮廓（静态安全）。
 * 显式 variations（哪怕为空数组）优先于 weight 合成。
 * 同 family 多 face 时按「样式偏好序（italic/oblique 互为次选、normal 最后）+ CSS Fonts 4 字重回退桶
 *（目标 400–500 取 [target,500] 最小字重优先等，与 air-font-stack weightPreferenceRank 同口径）」选最近的 face
 *（未指定 weight/style 时不参与排序、保持注册序）；字体描述还可带 fallbackFamilies / fallbacks / fallbackFamily
 * 回退链，主 family 未注册时依次尝试回退 family，全部未注册才抛 FACE_NOT_FOUND。
 * codePoint 参数只接受整数 codePoint 或恰好单个 code point 的字符串；多字符字符串（如 'AV'）抛 INVALID_CODE_POINT。
 * fontMetrics 支持 fontMetrics(faceOrSpec)、fontMetrics(fontBytes, { fontSizePx, faceIndex })（不注册 face、
 * 不改默认 face 的临时解析）与 fontMetrics(unitsPerEm, ascent, descent, lineGap)（纯数值归一化）三种形态。
 * 同一份 wasm exports/Instance 被多个 AirFontShaper 包装共享时，wasm 内部的「当前已解析 face」状态通过
 * WeakMap 挂在共享 exports 上，任何包装切换字体/字号后，其它包装下一次查询会自动重写字节并重解析，绝不串读度量。
 * wasm 实例化不读文件系统：wasm 字节、WebAssembly 命名空间 / Module / Instance 构造器或 instantiate 函数均由调用方注入。
 * M171：fs_* 输入暂存/校验委托给 canonical air-font/font-core-adapter.mjs（createFontCoreAdapter
 * 产生的 adapter 可通过 createFontShaper({ adapter }) / new AirFontShaper(adapter) 直接注入）。
 * M180：wasm 输入暂存迁到共享 audit-arena Font slot（64 字节对齐高水位容量、64 MiB 上限
 * fail-closed；fs_input_capacity 返回槽容量 >= 请求长度）。因此 skip-copy 快路径改为
 * 「owner 匹配 + 记录长度未截断 + 容量 >= 字节数」并保留解析后 fontHash 复核重试。
 */

import { createGraphemeTracker } from './grapheme-break.mjs';
import { FONT_ADAPTER_INTERNALS as adapterCore, isFontCoreAdapter } from './font-core-adapter.mjs';

export const FONT_SHAPER_REQUIRED_FUNCTIONS = Object.freeze([
  'fs_input_capacity',
  'fs_input_ensure_capacity',
  'fs_input_ptr',
  'fs_parse_face',
  'fs_units_per_em',
  'fs_font_hash',
  'fs_ascender_px',
  'fs_descender_px',
  'fs_line_height_px',
  'fs_advance_of',
  'fs_kern_of',
  'fs_output_ptr',
  'fs_fill_advances',
  'fs_check_shaping',
]);

export const FONT_SHAPER_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  ...FONT_SHAPER_REQUIRED_FUNCTIONS,
]);

// Optional variable-font variation export (M1022): NOT in REQUIRED lists above,
// so bind to the pinned 14-fs_* wasm stays valid; when a future wasm build
// exports it, this bridge applies wght coordinates through it. That build is
// a tracked Rust follow-up (add fs_set_variation, store coords in FaceMetrics,
// rebuild+repin wasm) and is out of this JS-only scope: until it lands the
// pinned wasm genuinely lacks variation support, so wghtApplied stays false
// and outlines shape at the default instance even though coordinates are
// canonicalized and cache-keyed.
export const FONT_SHAPER_VARIATION_FUNCTION = 'fs_set_variation';

export const SHAPING_OK = 0;
export const SHAPING_UNSUPPORTED_LIGATURE = 41;
export const SHAPING_UNSUPPORTED_CONTEXTUAL = 42;

export const FONT_SHAPER_ERROR = Object.freeze({
  WASM_UNAVAILABLE: 'WASM_UNAVAILABLE',
  INVALID_WASM_SOURCE: 'INVALID_WASM_SOURCE',
  WASM_COMPILE_FAILED: 'WASM_COMPILE_FAILED',
  WASM_INSTANTIATE_FAILED: 'WASM_INSTANTIATE_FAILED',
  ASYNC_INSTANTIATE_REQUIRED: 'ASYNC_INSTANTIATE_REQUIRED',
  MISSING_EXPORT: 'MISSING_EXPORT',
  INVALID_FONT_BYTES: 'INVALID_FONT_BYTES',
  FACE_PARSE_FAILED: 'FACE_PARSE_FAILED',
  FACE_NOT_FOUND: 'FACE_NOT_FOUND',
  NO_OPEN_FACE: 'NO_OPEN_FACE',
  INVALID_CODE_POINT: 'INVALID_CODE_POINT',
  INVALID_FONT_SIZE: 'INVALID_FONT_SIZE',
  DISPOSED: 'DISPOSED',
  INVALID_FALLBACK_OPTIONS: 'INVALID_FALLBACK_OPTIONS',
  INVALID_COVERAGE: 'INVALID_COVERAGE',
  INVALID_VARIATION: 'INVALID_VARIATION',
});

const FACE_REC = Symbol('airFontFaceRecord');
const MAX_U32 = 0xffffffff;
const MAX_CODE_POINT = 0x10ffff;

// 同一份 wasm exports（同一 engine 实例 / 线性内存）可能被多个 AirFontShaper 包装共享：
// 引擎内部只有一个全局「当前已解析 face」状态，因此加载状态必须挂在 exports 对象上共享，
// 不能让各包装各自缓存「我已解析」——否则包装 A 会读到包装 B 解析的另一份字体度量。
const SHARED_WASM_STATE = new WeakMap();
let nextGlobalFaceId = 1;

// Cached views of wasm linear memory, keyed by the memory object so wrappers sharing one
// instance reuse the same DataView / TypedArray objects. Every accessor reads the live
// `memory.buffer` first and rebuilds the views only when that reference (or its byteLength)
// changed: after memory.grow the previous buffer is detached and must never be touched.
const MEMORY_VIEWS = new WeakMap();

function memoryViewCache(memory) {
  let cache = MEMORY_VIEWS.get(memory);
  if (cache === undefined) {
    cache = { buffer: null, byteLength: -1, dv: null, f32: null, u8: null, u32: null };
    MEMORY_VIEWS.set(memory, cache);
  }
  const buffer = memory.buffer;
  const byteLength = buffer.byteLength;
  if (cache.dv === null || cache.buffer !== buffer || cache.byteLength !== byteLength) {
    cache.buffer = buffer;
    cache.byteLength = byteLength;
    cache.dv = new DataView(buffer);
    cache.u8 = new Uint8Array(buffer);
    const wordAligned = (byteLength & 3) === 0;
    cache.f32 = wordAligned ? new Float32Array(buffer) : null;
    cache.u32 = wordAligned ? new Uint32Array(buffer) : null;
  }
  return cache;
}

function allocateFaceId() {
  const id = nextGlobalFaceId;
  nextGlobalFaceId += 1;
  return id;
}

function getSharedWasmState(exportsObj) {
  let state = SHARED_WASM_STATE.get(exportsObj);
  if (!state) {
    state = { faceId: null, sizePx: null, variationKey: '', inputOwner: null, inputByteLength: 0, loaded: false };
    SHARED_WASM_STATE.set(exportsObj, state);
  }
  return state;
}

function normalizeMetricTuple(unitsPerEm, ascent, descent, lineGap) {
  const upemNum = Number(unitsPerEm);
  const ascNum = Number(ascent);
  const descNum = Number(descent);
  const gapNum = Number(lineGap);
  return {
    unitsPerEm: Number.isFinite(upemNum) && upemNum > 0 ? upemNum : 1000,
    ascent: Math.abs(Number.isFinite(ascNum) ? ascNum : 0),
    descent: Math.abs(Number.isFinite(descNum) ? descNum : 0),
    lineGap: Number.isFinite(gapNum) ? gapNum : 0,
  };
}

function resolveFaceOptions(optionsOrSize) {
  let opts;
  if (typeof optionsOrSize === 'number') opts = { fontSizePx: optionsOrSize };
  else if (optionsOrSize && typeof optionsOrSize === 'object') opts = optionsOrSize;
  else opts = {};
  const faceIndex = opts.faceIndex !== undefined ? Number(opts.faceIndex) : 0;
  if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex > MAX_U32) {
    throw new FontShaperError(`faceIndex must be a uint32 integer, got ${String(opts.faceIndex)}`, FONT_SHAPER_ERROR.FACE_PARSE_FAILED);
  }
  const sizePx = opts.fontSizePx !== undefined ? Number(opts.fontSizePx) : (opts.sizePx !== undefined ? Number(opts.sizePx) : 16);
  if (!Number.isFinite(sizePx) || sizePx <= 0) {
    throw new FontShaperError(`fontSizePx must be a positive finite number, got ${String(opts.fontSizePx !== undefined ? opts.fontSizePx : opts.sizePx)}`, FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
  }
  return { faceIndex, sizePx, opts, variationsInput: opts.variations };
}

export class FontShaperError extends Error {
  constructor(message, code = FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED, details = undefined) {
    super(message);
    this.name = 'FontShaperError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      for (const [k, v] of Object.entries(details)) {
        if (k !== 'name' && k !== 'message') this[k] = v;
      }
    }
  }
}

export function shapingReasonForCode(code) {
  return adapterCore.shapingReasonForCode(code);
}

export function validateFontShaperExports(exportsObj) {
  return adapterCore.validateExportsPresenceLenient(exportsObj, FONT_SHAPER_REQUIRED_FUNCTIONS);
}

function normalizeCodePoint(value) {
  // 只接受恰好单个 code point 的字符串（'A'、'😀'）；多字符字符串如 'AV' 必须被拒绝而不是静默取首字符
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT ? value : -1;
  }
  if (typeof value === 'string') {
    const len = value.length;
    if (len === 1) return value.charCodeAt(0);
    if (len === 2) {
      const hi = value.charCodeAt(0);
      const lo = value.charCodeAt(1);
      if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
        return ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
      }
    }
    return -1;
  }
  return -1;
}

function isSingleCodePointString(value) {
  if (typeof value !== 'string') return false;
  const len = value.length;
  if (len === 1) return true;
  if (len !== 2) return false;
  const hi = value.charCodeAt(0);
  const lo = value.charCodeAt(1);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function toUint8Array(value, label = 'bytes') {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  throw new FontShaperError(`${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`, FONT_SHAPER_ERROR.INVALID_FONT_BYTES);
}

function isThenable(value) {
  return Boolean(value && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function');
}

function resolveGlobalWebAssembly(options = {}) {
  if (options.WebAssembly) return options.WebAssembly;
  if (typeof WebAssembly !== 'undefined') return WebAssembly;
  return undefined;
}

function isWasmModuleLike(value, WA) {
  if (!value || typeof value !== 'object') return false;
  if (WA && typeof WA.Module === 'function' && value instanceof WA.Module) return true;
  return Object.prototype.toString.call(value) === '[object WebAssembly.Module]';
}

function extractExports(source) {
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) return null;
  if (source.exports && typeof source.exports === 'object') return source.exports;
  if (source.instance && source.instance.exports) return source.instance.exports;
  if (typeof source.fs_parse_face === 'function') return source;
  return null;
}

function resolveExportsFromResult(result) {
  const direct = extractExports(result);
  if (direct) return direct;
  if (result && result.instance) {
    const nested = extractExports(result.instance);
    if (nested) return nested;
  }
  return null;
}

/**
 * 同步实例化 wasm 并返回 AirFontShaper。
 * 支持：已实例化 exports / Instance（同步直接包装）；WebAssembly.Module 实例；
 * wasmBytes + 同步 Module/Instance 构造器（默认取全局 WebAssembly，或注入 WebAssembly / WebAssemblyModule）；
 * wasmBytes + 同步 instantiate(bytes, imports) 注入函数（若返回 Promise 则抛 ASYNC_INSTANTIATE_REQUIRED，改用 createFontShaperAsync）。
 */
export function createFontShaper(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new FontShaperError('createFontShaper expects an options object', FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
  }
  const providedAdapter = [options.adapter, options.exports, options.instance, options.shaperSource]
    .find((value) => isFontCoreAdapter(value)) || null;
  if (providedAdapter) return new AirFontShaper(providedAdapter, options);
  const WA = resolveGlobalWebAssembly(options);
  const preExports = extractExports(options.exports || options.instance || (extractExports(options.shaperSource) ? options.shaperSource : null))
    || (options.shaper && options.shaper.exports ? options.shaper.exports : null);
  if (preExports) {
    return new AirFontShaper(preExports, options);
  }

  let wasmModule = null;
  let wasmBytes = options.wasmBytes;

  if (isWasmModuleLike(wasmBytes, WA)) {
    wasmModule = wasmBytes;
    wasmBytes = undefined;
  }

  const WAM = options.WebAssemblyModule;
  if (!wasmModule && WAM) {
    if (isWasmModuleLike(WAM, WA)) {
      wasmModule = WAM;
    } else if (WAM.Module || WAM.Instance || WAM.instantiate) {
      // WebAssembly 命名空间形式（{ Module, Instance, instantiate }）
      return createFontShaper({
        ...options,
        WebAssembly: WAM,
        WebAssemblyModule: undefined,
      });
    } else if (typeof WAM === 'function') {
      if (wasmBytes === undefined || wasmBytes === null) {
        throw new FontShaperError('WebAssemblyModule factory/constructor given without wasmBytes', FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
      }
      const bytes = toUint8Array(wasmBytes, 'wasmBytes');
      let produced;
      try {
        produced = new WAM(bytes);
      } catch (ctorErr) {
        try {
          produced = WAM(bytes);
        } catch (callErr) {
          throw new FontShaperError(`failed to compile wasm via injected WebAssemblyModule: ${callErr && callErr.message ? callErr.message : String(callErr)}`, FONT_SHAPER_ERROR.WASM_COMPILE_FAILED, { cause: callErr });
        }
      }
      if (isThenable(produced)) {
        throw new FontShaperError('injected WebAssemblyModule returned a Promise; use await createFontShaperAsync(...)', FONT_SHAPER_ERROR.ASYNC_INSTANTIATE_REQUIRED);
      }
      const directExports = resolveExportsFromResult(produced);
      if (directExports) return new AirFontShaper(directExports, options);
      wasmModule = produced;
    }
  }

  if (typeof options.instantiate === 'function') {
    const input = wasmModule || (wasmBytes !== undefined && wasmBytes !== null ? toUint8Array(wasmBytes, 'wasmBytes') : undefined);
    let result;
    try {
      result = options.instantiate(input, options.imports || {});
    } catch (err) {
      throw new FontShaperError(`injected instantiate failed: ${err && err.message ? err.message : String(err)}`, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED, { cause: err });
    }
    if (isThenable(result)) {
      throw new FontShaperError('injected instantiate returned a Promise; use await createFontShaperAsync(...) instead', FONT_SHAPER_ERROR.ASYNC_INSTANTIATE_REQUIRED);
    }
    const exportsObj = resolveExportsFromResult(result);
    if (!exportsObj) {
      throw new FontShaperError('injected instantiate did not return wasm exports or an Instance', FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED);
    }
    return new AirFontShaper(exportsObj, options);
  }

  if (!WA) {
    throw new FontShaperError('WebAssembly is not available; pass WebAssembly, WebAssemblyModule, or instantiate', FONT_SHAPER_ERROR.WASM_UNAVAILABLE);
  }

  if (!wasmModule) {
    if (wasmBytes === undefined || wasmBytes === null || isThenable(wasmBytes)) {
      throw new FontShaperError('createFontShaper requires wasmBytes, WebAssemblyModule, or instantiate', FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
    }
    const bytes = toUint8Array(wasmBytes, 'wasmBytes');
    if (typeof WA.Module !== 'function') {
      throw new FontShaperError('injected WebAssembly has no synchronous Module constructor; use createFontShaperAsync', FONT_SHAPER_ERROR.WASM_UNAVAILABLE);
    }
    try {
      wasmModule = new WA.Module(bytes);
    } catch (err) {
      throw new FontShaperError(`failed to compile wasm module: ${err && err.message ? err.message : String(err)}`, FONT_SHAPER_ERROR.WASM_COMPILE_FAILED, { cause: err });
    }
  }

  try {
    const instance = typeof WA.Instance === 'function'
      ? new WA.Instance(wasmModule, options.imports || {})
      : null;
    if (!instance) {
      throw new Error('WebAssembly.Instance constructor unavailable');
    }
    return new AirFontShaper(instance.exports, options);
  } catch (err) {
    throw new FontShaperError(`failed to instantiate wasm module: ${err && err.message ? err.message : String(err)}`, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED, { cause: err });
  }
}

/**
 * 异步实例化 wasm（支持 Promise wasmBytes、WebAssembly.instantiate 或异步 instantiate 注入函数）。
 * 与 createFontShaper 返回同一 AirFontShaper 类型。
 */
export async function createFontShaperAsync(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new FontShaperError('createFontShaperAsync expects an options object', FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
  }
  const providedAdapter = [options.adapter, options.exports, options.instance, options.shaperSource]
    .find((value) => isFontCoreAdapter(value)) || null;
  if (providedAdapter) return new AirFontShaper(providedAdapter, options);
  const preExports = extractExports(options.exports || options.instance);
  if (preExports) return new AirFontShaper(preExports, options);

  const WA = resolveGlobalWebAssembly(options);
  let source = options.wasmBytes !== undefined ? options.wasmBytes : options.WebAssemblyModule;
  if (isThenable(source)) source = await source;

  if (typeof options.instantiate === 'function') {
    try {
      const result = await options.instantiate(source, options.imports || {});
      const exportsObj = resolveExportsFromResult(result);
      if (!exportsObj) throw new Error('no exports in instantiate result');
      return new AirFontShaper(exportsObj, options);
    } catch (err) {
      if (err instanceof FontShaperError) throw err;
      throw new FontShaperError(`injected async instantiate failed: ${err && err.message ? err.message : String(err)}`, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED, { cause: err });
    }
  }

  if (!WA) {
    throw new FontShaperError('WebAssembly is not available; pass WebAssembly or instantiate', FONT_SHAPER_ERROR.WASM_UNAVAILABLE);
  }

  try {
    if (isWasmModuleLike(source, WA)) {
      const instance = await WA.instantiate(source, options.imports || {});
      return new AirFontShaper(instance.exports || instance, options);
    }
    if (source instanceof Uint8Array || source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
      const bytes = toUint8Array(source, 'wasmBytes');
      if (typeof WA.instantiate === 'function') {
        const result = await WA.instantiate(bytes, options.imports || {});
        const exportsObj = resolveExportsFromResult(result);
        if (!exportsObj) throw new Error('no exports in WebAssembly.instantiate result');
        return new AirFontShaper(exportsObj, options);
      }
      const mod = new WA.Module(bytes);
      const instance = new WA.Instance(mod, options.imports || {});
      return new AirFontShaper(instance.exports, options);
    }
  } catch (err) {
    throw new FontShaperError(`async wasm instantiation failed: ${err && err.message ? err.message : String(err)}`, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED, { cause: err });
  }

  throw new FontShaperError('createFontShaperAsync requires wasmBytes (Uint8Array/ArrayBuffer), a WebAssembly.Module, or an instantiate function', FONT_SHAPER_ERROR.INVALID_WASM_SOURCE);
}

function normalizeFamilyName(value) {
  const first = value.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
  return first.toLowerCase();
}

const FAMILY_KEY_CACHE_LIMIT = 256;
const familyKeyCache = new Map();

function normalizeFontFamilyKey(family) {
  if (family === undefined || family === null) return '';
  if (Array.isArray(family)) return family.length ? String(family[0]).trim().toLowerCase().replace(/^['"]|['"]$/g, '') : '';
  if (typeof family === 'string') {
    const cached = familyKeyCache.get(family);
    if (cached !== undefined) return cached;
    const key = normalizeFamilyName(family);
    if (familyKeyCache.size >= FAMILY_KEY_CACHE_LIMIT) familyKeyCache.clear();
    familyKeyCache.set(family, key);
    return key;
  }
  return normalizeFamilyName(String(family));
}

// Full normalized CSS family list for a descriptor (familyList / fontFamilyList /
// fontFamilyCss / familyCss / family string / array), for chain building (M913).
// Contract: null/undefined input -> []; any other non-string non-array input ->
// INVALID_FALLBACK_OPTIONS; non-string or blank array entries -> same error.
function fallbackFamilyList(target, label) {
  if (target === undefined || target === null) return [];
  const fail = (message) => {
    throw new FontShaperError(message, FONT_SHAPER_ERROR.INVALID_FALLBACK_OPTIONS);
  };
  const parseCssList = (value) => {
    const names = [];
    for (const raw of String(value).split(',')) {
      const name = raw.trim().replace(/^['"]|['"]$/g, '').trim();
      if (name) names.push(name);
    }
    return names;
  };
  const fromArray = (list) => {
    const names = [];
    for (const item of list) {
      if (typeof item !== 'string') fail(`${label} entries must be strings, got ${typeof item}`);
      const trimmed = item.trim();
      if (!trimmed) fail(`${label} entries must not be blank`);
      for (const name of parseCssList(trimmed)) names.push(name);
    }
    return names;
  };
  if (Array.isArray(target)) return fromArray(target);
  if (typeof target === 'string') return parseCssList(target);
  if (typeof target === 'object') {
    const listFields = ['familyList', 'fontFamilyList', 'families', 'chain', 'fontFamilies'];
    for (const field of listFields) {
      const value = target[field];
      if (value !== undefined && value !== null) {
        if (!Array.isArray(value)) fail(`${label}.${field} must be an array of family names`);
        return fromArray(value);
      }
    }
    const cssFields = ['fontFamilyCss', 'familyCss', 'family'];
    for (const field of cssFields) {
      const value = target[field];
      if (value !== undefined && value !== null) {
        if (!Array.isArray(value) && typeof value !== 'string') {
          fail(`${label}.${field} must be a CSS family string or an array of names`);
        }
        return Array.isArray(value) ? fromArray(value) : parseCssList(value);
      }
    }
    const single = target.fontFamily !== undefined ? target.fontFamily : target.name;
    if (single !== undefined && single !== null) {
      if (!Array.isArray(single) && typeof single !== 'string') {
        fail(`${label} family must be a string or an array of names`);
      }
      return Array.isArray(single) ? fromArray(single) : parseCssList(single);
    }
    return [];
  }
  fail(`${label} must be a CSS family string, an array of names, or a descriptor object, got ${typeof target}`);
  return [];
}

// Value fingerprint for a fallback-chain field (string, string array, or a
// descriptor object resolved by fallbackFamilyList — e.g. {family:...},
// {families:[...]}, {familyList:[...]}). Joining the actual values (not just
// reference + length) means a chain mutated in place — array element
// writes/pushes, or property writes on a descriptor object — misses the memo
// and is re-resolved, matching the pre-memo contract where descriptors may be
// mutated between queries. Every element is length-prefixed so a crafted
// element embedding the \x00 delimiter plus an index pattern cannot collide
// with a multi-element fingerprint. Object descriptors fingerprint their
// resolved name list (fallbackFamilyList with a fixed label), so a descriptor
// whose properties changed in place yields a different fingerprint even at
// the same reference. A descriptor that fallbackFamilyList rejects (bad
// shapes/entries) fingerprints to null and falls back to reference identity:
// the memo then misses only on reference change, and the subsequent
// recompute re-runs fallbackFamilyList and re-throws the same validation
// error the pre-memo code raised — validation itself is never memoized.
function chainValueFingerprint(value, label) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return `s:${value.length}:${value}`;
  if (Array.isArray(value)) {
    let fingerprint = `a:${value.length}:`;
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const text = String(item);
      fingerprint += `${i}:${typeof item}:${text.length}:${text}\x00`;
    }
    return fingerprint;
  }
  if (typeof value === 'object') {
    let names;
    try {
      names = fallbackFamilyList(value, label || 'chain');
    } catch (_invalidChain) {
      return null;
    }
    let fingerprint = `o:${names.length}:`;
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i];
      fingerprint += `${i}:${name.length}:${name}\x00`;
    }
    return fingerprint;
  }
  // Numbers/booleans etc. keep the legacy String() coercion path.
  const text = String(value);
  return `x:${typeof value}:${text.length}:${text}`;
}

function chainFieldMatches(fingerprint, ref, current, label) {
  return fingerprint === null ? ref === current : fingerprint === chainValueFingerprint(current, label);
}

function faceFontId(faceRec) {
  if (faceRec._fontId !== undefined) return faceRec._fontId;
  const base = `${faceRec.family}|${faceRec.weight}|${faceRec.style}|${faceRec.faceIndex}`;
  const vKey = faceRec.variationKey || variationKeyOf(faceRec.variations || null);
  const id = vKey ? `${base}|${vKey}` : base;
  faceRec._fontId = id;
  return id;
}

function normalizeWeight(weight) {
  if (typeof weight === 'number' && Number.isFinite(weight)) return weight;
  if (typeof weight === 'string') {
    const w = weight.trim().toLowerCase();
    if (w === 'normal') return 400;
    if (w === 'bold') return 700;
    const n = Number(w);
    if (Number.isFinite(n)) return n;
  }
  return 400;
}

function normalizeStyle(style) {
  return typeof style === 'string' && style.trim()
    ? style.trim().toLowerCase().split(/\s+/)[0]
    : 'normal';
}

// CSS Fonts 样式偏好序：请求样式最优先，其余斜体类互为次选、normal 兜底（与 air-font-stack 同口径）。
const STYLE_PREFERENCE_ORDER = Object.freeze({
  normal: Object.freeze(['normal', 'oblique', 'italic']),
  italic: Object.freeze(['italic', 'oblique', 'normal']),
  oblique: Object.freeze(['oblique', 'italic', 'normal']),
});

function stylePreferenceRank(recStyle, wantStyle) {
  if (recStyle === wantStyle) return 0;
  const order = STYLE_PREFERENCE_ORDER[wantStyle];
  if (!order) return 1;
  const idx = order.indexOf(recStyle);
  return idx >= 0 ? idx : order.length;
}

// CSS Fonts 4 字重回退桶（与 air-font-stack index.mjs weightPreferenceRank 同口径，本地实现避免反向依赖）：
// 目标 400..500：先取 [target,500] 内最小字重，再取 target 以下最大字重，最后取 >500 最小字重；
// 目标 <400：先取 <=target 最大字重，再取 >target 最小字重；目标 >500：先取 >=target 最小字重，再取 <target 最大字重。
function weightPreferenceRank(weight, target) {
  if (target >= 400 && target <= 500) {
    if (weight >= target && weight <= 500) return [0, weight];
    if (weight < target) return [1, -weight];
    return [2, weight];
  }
  if (target < 400) {
    if (weight <= target) return [0, -weight];
    return [1, weight];
  }
  if (weight >= target) return [0, weight];
  return [1, -weight];
}

function compareWeightRank(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

// 在同 family 候选 face 中选样式最近、CSS Fonts 4 字重桶最优者；未指定项不参与排序、平局保持注册序。
function pickBestFace(candidates, wantWeight, wantStyle) {
  let best = null;
  let bestStyleRank = Infinity;
  let bestWeightRank = null;
  for (const rec of candidates) {
    const styleRank = wantStyle === undefined ? 0 : stylePreferenceRank(rec.style, wantStyle);
    const weightRank = wantWeight === undefined
      ? [0, 0]
      : weightPreferenceRank(Number(rec.weight) || 400, wantWeight);
    if (best === null || styleRank < bestStyleRank
      || (styleRank === bestStyleRank && compareWeightRank(weightRank, bestWeightRank) < 0)) {
      best = rec;
      bestStyleRank = styleRank;
      bestWeightRank = weightRank;
    }
  }
  return best;
}

// 归一化字体描述上的回退 family 链（fallbackFamilies / fallbacks / fallbackFamily，数组或逗号字符串）。
const EMPTY_FALLBACK_KEYS = Object.freeze([]);

function fallbackFamilyKeys(target) {
  if (!target || typeof target !== 'object') return EMPTY_FALLBACK_KEYS;
  const raw = target.fallbackFamilies !== undefined
    ? target.fallbackFamilies
    : (target.fallbacks !== undefined ? target.fallbacks : target.fallbackFamily);
  if (raw === undefined || raw === null) return EMPTY_FALLBACK_KEYS;
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  const keys = [];
  for (const item of list) {
    const key = normalizeFontFamilyKey(item);
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

// Per-face metrics cache bound: distinct font sizes are caller-driven
// (e.g. per-frame zoom sizes), so the cache must not grow without limit.
// Default 64 sizes per face (LRU by Map insertion order); 0 means unbounded.
export const DEFAULT_METRICS_CACHE_LIMIT = 64;

// Per-face advance/kern result cache bound: entries are keyed by exact sizePx and code point
// (pure functions of the face's private bytes, faceIndex and sizePx once parsed). Bounded FIFO
// eviction keeps memory flat under adversarial code-point/size streams.
const ADVANCE_QUERY_CACHE_LIMIT = 32768;
const KERN_QUERY_CACHE_LIMIT = 32768;

// M1022: per-face variation state. `rec.variations` is the canonical frozen
// list ({ tag, value } sorted by tag) established at openFace time, and
// `rec.variationKey` its cache key. Every size/advance/kern cache key and the
// shared-wasm loaded-state triple include it so a variable font shaped at two
// wght values never collides (weight-900 must not reuse weight-400 outlines).
const VARIATION_TAG_RE = /^[ -~]{4}$/;

function normalizeVariationTag(tag) {
  return typeof tag === 'string' ? tag : '';
}

// Canonicalize a variations input (array of {tag,value} / [tag,value] pairs,
// { tag: value } map, or Map) into a frozen [{ tag, value }] sorted by tag.
// Tags must be exactly 4 printable ASCII chars (OpenType tags are bytes).
// Returns null when nothing usable is present (undefined/null/empty).
function canonicalVariations(input, label = 'variations') {
  if (input === undefined || input === null) return null;
  const fail = (message) => {
    throw new FontShaperError(message, FONT_SHAPER_ERROR.INVALID_VARIATION);
  };
  const raw = [];
  const pushPair = (tag, value) => {
    const t = normalizeVariationTag(tag);
    if (!VARIATION_TAG_RE.test(t)) {
      fail(`${label} tag must be exactly 4 printable ASCII characters, got ${JSON.stringify(tag)}`);
    }
    const v = Number(value);
    if (!Number.isFinite(v)) {
      fail(`${label} value for tag "${t}" must be a finite number, got ${String(value)}`);
    }
    raw.push({ tag: t, value: v });
  };
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item)) pushPair(item[0], item[1]);
      else if (item && typeof item === 'object') {
        const tag = item.tag !== undefined ? item.tag : item.axis;
        pushPair(tag, item.value !== undefined ? item.value : item.coordinate);
      } else fail(`${label} entries must be { tag, value } objects or [tag, value] pairs`);
    }
  } else if (input instanceof Map) {
    for (const [tag, value] of input) pushPair(tag, value);
  } else if (typeof input === 'object') {
    for (const [tag, value] of Object.entries(input)) pushPair(tag, value);
  } else {
    fail(`${label} must be an array, a Map, or a { tag: value } object, got ${typeof input}`);
  }
  if (raw.length === 0) return null;
  raw.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  const out = [];
  for (const pair of raw) {
    const last = out[out.length - 1];
    if (last && last.tag === pair.tag) last.value = pair.value;
    else out.push({ tag: pair.tag, value: pair.value });
  }
  for (const pair of out) Object.freeze(pair);
  return Object.freeze(out);
}

function variationKeyOf(canonical) {
  return canonical ? canonical.map((p) => `${p.tag}=${p.value}`).join(',') : '';
}

// Resolve the effective variation list for a face record: explicit variations
// win; otherwise synthesize wght from the (normalized) descriptor weight.
function effectiveVariationsFor(explicit, weight) {
  if (explicit !== undefined) return canonicalVariations(explicit);
  const w = Number(weight);
  if (Number.isFinite(w) && w !== 400) {
    return Object.freeze([Object.freeze({ tag: 'wght', value: w })]);
  }
  return null;
}

// metricsBySize keys: bare numeric size (back-compat with existing records
// and tests that read has(sizePx)) or `${sizePx}+${variationKey}`.
function metricsCacheKey(sizePx, variationKey) {
  return variationKey ? `${sizePx}+${variationKey}` : sizePx;
}

function boundedCachePut(map, key, value, limit) {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

const CP_KEY_CACHE_LIMIT = 4096;

function sizeKeyPrefixFor(owner, sizePx) {
  let memo = owner._sizeKeyMemo;
  if (memo === undefined || memo.sizePx !== sizePx) {
    memo = { sizePx, prefix: `${sizePx}|` };
    owner._sizeKeyMemo = memo;
  }
  return memo.prefix;
}

function variationKeySuffixFor(owner, vKey) {
  if (!vKey) return '';
  if (owner._vKeySuffixSource !== vKey) {
    owner._vKeySuffixSource = vKey;
    owner._vKeySuffix = `|${vKey}`;
  }
  return owner._vKeySuffix;
}

function advanceKeyFor(faceRec, keyPrefix, keySuffix, cp) {
  let memo = faceRec.advanceKeyMemo;
  if (memo === undefined || memo.prefix !== keyPrefix || memo.suffix !== keySuffix) {
    memo = { prefix: keyPrefix, suffix: keySuffix, map: new Map() };
    faceRec.advanceKeyMemo = memo;
  }
  let key = memo.map.get(cp);
  if (key === undefined) {
    key = `${keyPrefix}${cp}${keySuffix}`;
    if (memo.map.size >= CP_KEY_CACHE_LIMIT) memo.map.clear();
    memo.map.set(cp, key);
  }
  return key;
}

function kernKeyFor(faceRec, keyPrefix, keySuffix, left, right) {
  let memo = faceRec.kernKeyMemo;
  if (memo === undefined || memo.prefix !== keyPrefix || memo.suffix !== keySuffix) {
    memo = { prefix: keyPrefix, suffix: keySuffix, map: new Map() };
    faceRec.kernKeyMemo = memo;
  }
  const pair = left * 0x110000 + right;
  let key = memo.map.get(pair);
  if (key === undefined) {
    key = `${keyPrefix}${left}|${right}${keySuffix}`;
    if (memo.map.size >= CP_KEY_CACHE_LIMIT) memo.map.clear();
    memo.map.set(pair, key);
  }
  return key;
}

export class AirFontShaper {
  constructor(exportsObj, options = {}) {
    const adapter = isFontCoreAdapter(exportsObj) ? exportsObj : null;
    if (adapter && adapter.disposed) {
      throw new FontShaperError('font core adapter has been disposed', FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED);
    }
    const rawExports = adapter ? adapter.exports : exportsObj;
    const check = adapter ? { ok: true, missing: [] } : validateFontShaperExports(rawExports);
    if (!check.ok) {
      throw new FontShaperError(`font shaper wasm missing required exports: ${check.missing.join(', ')}`, FONT_SHAPER_ERROR.MISSING_EXPORT, { missing: check.missing });
    }
    const opts = options && typeof options === 'object' ? options : {};
    const limitRaw = opts.metricsCacheLimit === undefined ? DEFAULT_METRICS_CACHE_LIMIT : Number(opts.metricsCacheLimit);
    this.metricsCacheLimit = Number.isInteger(limitRaw) && limitRaw >= 0 ? limitRaw : DEFAULT_METRICS_CACHE_LIMIT;
    this.adapter = adapter;
    this.exports = rawExports;
    this.memory = adapter ? adapter.memory : rawExports.memory;
    this.face = null;
    this.lastErrorCode = 0;
    this._faces = [];
    this._defaultFace = null;
    this._disposed = false;
    this._shared = getSharedWasmState(rawExports);
    this._fnsSource = null;
    this._fns = null;
    this._viewBuffer = null;
    this._viewBufferLen = 0;
    this._dvView = null;
    this._f32View = null;
    this._cpScratch = [];
    this._resolveResult = { faceRec: null, sizePx: 0, variations: undefined };
    this._sizeKeyMemo = undefined;
    this._vKeySuffixSource = undefined;
    this._vKeySuffix = '';
    // Face-list epoch + value-keyed resolution memo: invalidated on openFace/dispose.
    this._facesEpoch = 0;
    this._resolveCache = new Map();
    this._resolveMemoKey = null;
    this._resolveMemoFamily = null;
    this._resolveMemoWeight = null;
    this._resolveMemoStyle = null;
    this._resolveMemoSize = null;
    this._resolveMemoFb = null;
    this._shaperFs = adapter ? null : adapterCore.createShaperFsAccess(() => this.exports, this.memory, (message, details) => {
      throw new FontShaperError(message, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED, details);
    });
  }

  _assertAlive() {
    if (this._disposed) {
      throw new FontShaperError('font shaper has been disposed', FONT_SHAPER_ERROR.DISPOSED);
    }
  }

  _exportFns() {
    const src = this.exports;
    if (this._fns !== null && this._fnsSource === src) return this._fns;
    const bind = (name) => {
      const fn = src[name];
      return typeof fn === 'function' ? fn.bind(src) : fn;
    };
    const fns = {
      fs_input_capacity: bind('fs_input_capacity'),
      fs_input_ensure_capacity: bind('fs_input_ensure_capacity'),
      fs_input_ptr: bind('fs_input_ptr'),
      fs_parse_face: bind('fs_parse_face'),
      fs_units_per_em: bind('fs_units_per_em'),
      fs_font_hash: bind('fs_font_hash'),
      fs_ascender_px: bind('fs_ascender_px'),
      fs_descender_px: bind('fs_descender_px'),
      fs_line_height_px: bind('fs_line_height_px'),
      fs_advance_of: bind('fs_advance_of'),
      fs_kern_of: bind('fs_kern_of'),
      fs_output_ptr: bind('fs_output_ptr'),
      fs_fill_advances: bind('fs_fill_advances'),
      fs_check_shaping: bind('fs_check_shaping'),
    };
    this._fnsSource = src;
    this._fns = fns;
    return fns;
  }

  _memoryViews() {
    const cache = memoryViewCache(this.memory);
    this._viewBuffer = cache.buffer;
    this._viewBufferLen = cache.byteLength;
    this._dvView = cache.dv;
    this._f32View = cache.f32;
    return cache;
  }

  _readOutputFloats(result, outPtr, written) {
    if (written <= 0) return;
    const cache = this._memoryViews();
    const buffer = cache.buffer;
    const end = outPtr + written * 4;
    if (outPtr >= 0 && end <= buffer.byteLength) {
      if ((outPtr & 3) === 0 && cache.f32 !== null) {
        const base = outPtr >>> 2;
        const f32 = cache.f32;
        for (let i = 0; i < written; i += 1) result[i] = f32[base + i];
        return;
      }
      const dv = cache.dv;
      for (let i = 0; i < written; i += 1) result[i] = dv.getFloat32(outPtr + i * 4, true);
      return;
    }
    result.set(adapterCore.readRawFloat32(this.memory, outPtr, written), 0);
  }

  _writeBytesToInput(bytes) {
    const n = bytes.byteLength;
    if (this.adapter) {
      this.adapter.stageInput(bytes);
    } else {
      this._shaperFs.stageInputBytes(bytes);
    }
    this._shared.inputByteLength = n;
  }

  _stageInputCodePoints(cps) {
    if (this.adapter) this.adapter.stageCodePoints(cps);
    else this._shaperFs.stageInputCodePoints(cps);
  }

  // Apply the canonical variation list to the just-parsed wasm face through
  // the OPTIONAL fs_set_variation export when present. Returns true when a
  // variation-capable export exists and every coordinate was accepted;
  // returns false (no throw) when the pinned wasm predates the export, so
  // static callers keep the historical default-outline behavior. Callers
  // that explicitly requested variations gate on this result themselves.
  // M1022 honesty note (review r1 p2-2): the name `wghtApplied` below records
  // only this bridge's outcome — true means the optional setter accepted
  // every coordinate right after fs_parse_face; false covers both "no setter
  // in the pinned wasm" and "setter rejected" and must never be read as
  // "wght shaped". With the pinned wasm outlines stay at the default
  // instance until the tracked Rust follow-up rebuilds+repins the wasm.
  _applyVariationsToWasm(variations) {
    const setter = this.exports[FONT_SHAPER_VARIATION_FUNCTION];
    if (typeof setter !== 'function' || !variations || variations.length === 0) return false;
    for (const pair of variations) {
      const tagCode = (pair.tag.charCodeAt(0) << 24) | (pair.tag.charCodeAt(1) << 16)
        | (pair.tag.charCodeAt(2) << 8) | pair.tag.charCodeAt(3);
      const rc = setter(tagCode >>> 0, Number(pair.value));
      if (rc !== 0) return false;
    }
    return true;
  }

  _ensureFaceSize(faceRec, sizePx, variationsOverride) {
    const fns = this._exportFns();
    if (!Number.isFinite(sizePx) || sizePx <= 0) {
      throw new FontShaperError(`fontSizePx must be a positive finite number, got ${String(sizePx)}`, FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
    }
    // 加载状态挂在共享 exports（wasm engine 实例）上：同一 instance 的多个包装互相可见，绝不各自以为「已解析」。
    // Rust FaceMetrics 在 fs_parse_face 时私有拷贝了 font_bytes，fs_advance_of/fs_kern_of/fs_fill_advances/fs_check_shaping
    // 只读这份私有 metrics、不读 input 缓冲：因此 getAdvances/checkShaping 覆写 input 码点区不影响已解析的 metrics，
    // 缓存命中只看 loaded + faceId + sizePx + variationKey（外加 fs_font_hash 校验防止外部裸 exports 调用篡改 metrics）。
    // M1022: a variable font shaped at wght 900 must never reuse the wght-400
    // resident metrics, so the shared loaded triple and every per-face cache
    // key below carry the canonical variation key.
    const variations = variationsOverride !== undefined
      ? canonicalVariations(variationsOverride)
      : (faceRec.variations || null);
    const vKey = variationsOverride !== undefined
      ? variationKeyOf(variations)
      : (faceRec.variationKey || variationKeyOf(variations));
    const mKey = metricsCacheKey(sizePx, vKey);
    const state = this._shared;
    if (state.loaded && state.faceId === faceRec.id && state.sizePx === sizePx
      && (state.variationKey || '') === vKey) {
      const cached = faceRec.metricsBySize.get(mKey);
      if (cached) {
        if ((fns.fs_font_hash() >>> 0) === cached.fontHash) {
          // LRU touch: reinsert so the bound below evicts the least-recent size.
          faceRec.metricsBySize.delete(mKey);
          faceRec.metricsBySize.set(mKey, cached);
          return cached;
        }
        // metrics 被桥外调用方替换：强制重写 input 字节后再解析
        state.loaded = false;
        state.inputOwner = null;
        state.inputByteLength = 0;
      }
    }
    let owner = faceRec._inputOwnerKey;
    if (owner === undefined) {
      owner = `font:${faceRec.id}`;
      faceRec._inputOwnerKey = owner;
    }
    const byteLength = faceRec.bytes.byteLength;
    // 仅当 input 仍完整保留本 face 的字节（owner 匹配、长度未截断、Font slot 高水位容量 >= 请求长度）才跳过 19.7MB 拷贝；
    // 解析后用 wasm 对实际 input 算出的 fnv1a(fontHash) 与首次解析记录的 hash 比对，绝不读陈旧字节。
    const inputCapacity = this.exports.fs_input_capacity() >>> 0;
    const canSkipCopy = state.inputOwner === owner
      && state.inputByteLength === byteLength
      && inputCapacity >= byteLength;
    if (!canSkipCopy) {
      this._writeBytesToInput(faceRec.bytes);
      state.inputOwner = owner;
    }
    state.loaded = false;
    let rc = fns.fs_parse_face(faceRec.faceIndex >>> 0, sizePx);
    this.lastErrorCode = rc;
    let fontHash = rc === 0 ? (fns.fs_font_hash() >>> 0) : 0;
    const hashMismatch = rc === 0 && faceRec.fontHash !== undefined && fontHash !== faceRec.fontHash;
    if (canSkipCopy && (rc !== 0 || hashMismatch)) {
      // 跳过重写的前提是 input 字节仍是本 face 的字节；若外部裸调用方动过 input，parse 可能报 UnknownMagic
      // 或解析到别的字节导致 fontHash 不符——此时必须重写精确字节并重试一次，绝不返回错误字体的度量。
      this._writeBytesToInput(faceRec.bytes);
      state.inputOwner = owner;
      state.loaded = false;
      rc = fns.fs_parse_face(faceRec.faceIndex >>> 0, sizePx);
      this.lastErrorCode = rc;
      fontHash = rc === 0 ? (fns.fs_font_hash() >>> 0) : 0;
    }
    if (rc !== 0) {
      state.loaded = false;
      state.faceId = null;
      state.sizePx = null;
      state.variationKey = '';
      state.inputOwner = null;
      state.inputByteLength = 0;
      throw new FontShaperError(`fs_parse_face failed with native error code ${rc}`, FONT_SHAPER_ERROR.FACE_PARSE_FAILED, {
        nativeCode: rc,
        parseErrorCode: rc,
      });
    }
    faceRec.fontHash = fontHash;
    if (variations && variations.length > 0) {
      faceRec.wghtApplied = this._applyVariationsToWasm(variations);
    }

    const unitsPerEm = fns.fs_units_per_em() >>> 0;
    const ascPx = fns.fs_ascender_px();
    const descSignedPx = fns.fs_descender_px();
    const lineHeightPx = fns.fs_line_height_px();
    const ascent = Math.abs(ascPx);
    const descent = Math.abs(descSignedPx);
    const lineGap = lineHeightPx - (ascent + descent);
    const scale = sizePx > 0 && unitsPerEm > 0 ? unitsPerEm / sizePx : 0;

    const metrics = {
      unitsPerEm,
      fontHash,
      fontSizePx: sizePx,
      sizePx,
      ascent,
      descent,
      lineGap,
      ascentPx: ascent,
      descentPx: descent,
      lineGapPx: lineGap,
      ascenderPx: ascent,
      descenderPx: descent,
      lineHeightPx,
      lineHeight: lineHeightPx,
      descenderPxSigned: descSignedPx,
      ascenderUnits: scale ? Math.round(ascPx * scale) : 0,
      descenderUnits: scale ? Math.round(descSignedPx * scale) : 0,
      lineGapUnits: scale ? Math.round(lineGap * scale) : 0,
      faceIndex: faceRec.faceIndex,
      variations: variations ? variations.map((pair) => ({ tag: pair.tag, value: pair.value })) : [],
      variationKey: vKey,
      weight: faceRec.weight,
    };
    faceRec.metricsBySize.delete(mKey);
    faceRec.metricsBySize.set(mKey, metrics);
    const cacheLimit = this.metricsCacheLimit;
    if (cacheLimit > 0) {
      while (faceRec.metricsBySize.size > cacheLimit) {
        const oldest = faceRec.metricsBySize.keys().next().value;
        if (oldest === undefined) break;
        faceRec.metricsBySize.delete(oldest);
      }
    }
    state.faceId = faceRec.id;
    state.sizePx = sizePx;
    state.variationKey = vKey;
    state.inputOwner = owner;
    state.loaded = true;
    return metrics;
  }

  /**
   * 打开字体 face。
   * openFace(fontBytes, { faceIndex=0, fontSizePx=16, family, weight, style, variations } = {})
   * openFace({ bytes, faceIndex, fontSizePx, family, weight, style, variations })
   * variations: [{ tag, value }] / { tag: value } / Map; when omitted a
   * non-400 weight synthesizes a wght coordinate (M1022).
   * openFace(fontBytes, fontSizePxNumber)
   */
  openFace(fontBytesOrSpec, optionsOrSize = {}) {
    this._assertAlive();
    let bytesInput = fontBytesOrSpec;
    let optsInput = optionsOrSize;
    if (fontBytesOrSpec && typeof fontBytesOrSpec === 'object' && !isByteSource(fontBytesOrSpec)) {
      const spec = fontBytesOrSpec;
      bytesInput = spec.bytes !== undefined ? spec.bytes : (spec.fontBytes !== undefined ? spec.fontBytes : spec.data);
      optsInput = spec;
    }

    const bytes = toUint8Array(bytesInput, 'fontBytes');
    if (bytes.byteLength === 0) {
      throw new FontShaperError('fontBytes must not be empty', FONT_SHAPER_ERROR.INVALID_FONT_BYTES);
    }
    const { faceIndex, sizePx, opts, variationsInput } = resolveFaceOptions(optsInput);

    const resolvedFamily = opts.family !== undefined ? opts.family : (opts.fontFamily !== undefined ? opts.fontFamily : `face-${this._faces.length + 1}`);
    const weight = normalizeWeight(opts.weight);
    const variations = effectiveVariationsFor(variationsInput, weight);
    const rec = {
      id: allocateFaceId(),
      bytes,
      faceIndex,
      family: resolvedFamily,
      familyKey: normalizeFontFamilyKey(resolvedFamily),
      weight,
      style: normalizeStyle(opts.style),
      sizePx,
      metricsBySize: new Map(),
      variations,
      variationKey: variationKeyOf(variations),
      wghtApplied: false,
    };

    const metrics = this._ensureFaceSize(rec, sizePx);
    const handle = {
      id: rec.id,
      faceIndex,
      family: rec.family,
      fontFamily: rec.family,
      weight: rec.weight,
      style: rec.style,
      sizePx,
      fontSizePx: sizePx,
      unitsPerEm: metrics.unitsPerEm,
      fontHash: metrics.fontHash,
      ascent: metrics.ascent,
      descent: metrics.descent,
      lineGap: metrics.lineGap,
      ascenderPx: metrics.ascentPx,
      descenderPx: metrics.descentPx,
      ascentPx: metrics.ascentPx,
      descentPx: metrics.descentPx,
      lineGapPx: metrics.lineGapPx,
      lineHeightPx: metrics.lineHeightPx,
      lineHeight: metrics.lineHeightPx,
      variations: variations ? variations.map((pair) => ({ tag: pair.tag, value: pair.value })) : [],
      variationKey: rec.variationKey,
      wghtApplied: rec.wghtApplied === true,
    };
    Object.defineProperty(handle, FACE_REC, { value: rec, enumerable: false });
    rec.handle = handle;
    this._faces.push(rec);
    this._facesEpoch += 1;
    this._resolveCache.clear();
    this._defaultFace = rec;
    this.face = handle;
    return handle;
  }

  openFont(fontBytesOrSpec, optionsOrSize = {}) {
    return this.openFace(fontBytesOrSpec, optionsOrSize);
  }

  registerFont(familyOrSpec, fontBytes, options = {}) {
    if (familyOrSpec && typeof familyOrSpec === 'object' && isByteSource(familyOrSpec)) {
      return this.openFace(familyOrSpec, options);
    }
    if (familyOrSpec && typeof familyOrSpec === 'object') {
      return this.openFace({ ...familyOrSpec, ...(fontBytes && typeof fontBytes === 'object' && !isByteSource(fontBytes) ? fontBytes : options) });
    }
    const opts = fontBytes && typeof fontBytes === 'object' && !isByteSource(fontBytes)
      ? { ...fontBytes, family: familyOrSpec }
      : { ...options, family: familyOrSpec };
    return this.openFace(fontBytes, opts);
  }

  hasFamily(family) {
    const key = normalizeFontFamilyKey(family);
    return this._faces.some((rec) => rec.familyKey === key);
  }

  _resolveFace(target, sizeOverride, variationsOverride) {
    this._assertAlive();
    let rec = null;
    let sizePx = sizeOverride;
    // M1022: per-call variations come from the descriptor (variations /
    // variationSettings?) only via `variations`; validate eagerly here so a
    // bad descriptor fails closed instead of silently shaping at default.
    let callVariations;
    if (variationsOverride !== undefined) {
      callVariations = canonicalVariations(variationsOverride, 'variations');
    } else if (target && typeof target === 'object' && !target[FACE_REC] && target.variations !== undefined) {
      callVariations = canonicalVariations(target.variations, 'variations');
    }

    if (target === undefined || target === null) {
      rec = this._defaultFace;
      if (rec && sizePx === undefined) sizePx = rec.handle ? rec.handle.sizePx : rec.sizePx;
    } else if (typeof target === 'object' && target[FACE_REC]) {
      rec = target[FACE_REC];
      if (sizePx === undefined) {
        sizePx = target.sizePx !== undefined ? Number(target.sizePx)
          : (target.fontSizePx !== undefined ? Number(target.fontSizePx) : rec.sizePx);
      }
    } else if (typeof target === 'string' || (typeof target === 'object' && (target.family !== undefined || target.fontFamily !== undefined))) {
      const famInput = typeof target === 'string' ? target : (target.family !== undefined ? target.family : target.fontFamily);
      const key = normalizeFontFamilyKey(famInput);
      const wantWeight = typeof target === 'object' && target.weight !== undefined ? normalizeWeight(target.weight) : undefined;
      const wantStyle = typeof target === 'object' && target.style !== undefined ? normalizeStyle(target.style) : undefined;
      const isObjectTarget = typeof target === 'object';
      const fbKeys = isObjectTarget ? fallbackFamilyKeys(target) : EMPTY_FALLBACK_KEYS;
      // Value-keyed resolution memo (cleared whenever the face list changes):
      // building the key from the descriptor's current values keeps mutated or
      // fresh descriptor bags correct while repeated queries (layoutText calls
      // getAdvance/getKern/getMetrics per code point) skip the family filter and
      // pickBestFace scan. Per-call variations and size overrides bypass it.
      let resolveKey = null;
      if (sizeOverride === undefined && variationsOverride === undefined && callVariations === undefined
        && (!isObjectTarget || target.variations === undefined)) {
        if (!isObjectTarget) {
          resolveKey = `S|${key}`;
        } else {
          const rawSizeVal = target.sizePx !== undefined ? target.sizePx : target.fontSizePx;
          const sizeKeyOk = rawSizeVal === undefined || typeof rawSizeVal === 'number'
            || typeof rawSizeVal === 'string' || typeof rawSizeVal === 'boolean';
          if (sizeKeyOk) {
            const rawSize = rawSizeVal === undefined ? '' : String(rawSizeVal);
            const wKey = wantWeight === undefined ? '' : String(wantWeight);
            const sKey = wantStyle === undefined ? '' : wantStyle;
            const fbKey = fbKeys.length === 0 ? '' : fbKeys.join(',');
            const sameAsMemo = this._resolveMemoKey !== null
              && this._resolveMemoFamily === key
              && this._resolveMemoWeight === wKey
              && this._resolveMemoStyle === sKey
              && this._resolveMemoSize === rawSize
              && this._resolveMemoFb === fbKey;
            // Same descriptor values as the previous lookup: reuse the memoized
            // string instead of re-allocating the composite resolve key.
            resolveKey = sameAsMemo ? this._resolveMemoKey : `O|${key}|${wKey}|${sKey}|${rawSize}|${fbKey}`;
            if (!sameAsMemo) {
              this._resolveMemoFamily = key;
              this._resolveMemoWeight = wKey;
              this._resolveMemoStyle = sKey;
              this._resolveMemoSize = rawSize;
              this._resolveMemoFb = fbKey;
              this._resolveMemoKey = resolveKey;
            }
          }
        }
        if (resolveKey !== null) {
          const cachedResolution = this._resolveCache.get(resolveKey);
          if (cachedResolution !== undefined) return cachedResolution;
        }
      }
      rec = null;
      const candidateKeys = [key];
      for (const fbKey of fbKeys) {
        if (fbKey !== key && !candidateKeys.includes(fbKey)) candidateKeys.push(fbKey);
      }
      for (const candidateKey of candidateKeys) {
        const candidates = this._faces.filter((r) => r.familyKey === candidateKey);
        if (candidates.length > 0) {
          rec = pickBestFace(candidates, wantWeight, wantStyle);
          break;
        }
      }
      if (!rec) {
        throw new FontShaperError(`no face registered for family "${String(famInput)}"; call openFace(fontBytes, { family }) first`, FONT_SHAPER_ERROR.FACE_NOT_FOUND);
      }
      if (sizePx === undefined) {
        sizePx = typeof target === 'object'
          ? Number(target.sizePx !== undefined ? target.sizePx : (target.fontSizePx !== undefined ? target.fontSizePx : rec.sizePx))
          : rec.sizePx;
      }
      if (resolveKey !== null) {
        const resolved = { faceRec: rec, sizePx: Number(sizePx), variations: undefined };
        if (this._resolveCache.size >= 512) this._resolveCache.clear();
        this._resolveCache.set(resolveKey, resolved);
        return resolved;
      }
    } else if (typeof target === 'number' && Number.isFinite(target)) {
      rec = this._defaultFace;
      sizePx = target;
    }

    if (!rec) {
      throw new FontShaperError('no open face; call openFace(fontBytes, options) before querying metrics', FONT_SHAPER_ERROR.NO_OPEN_FACE);
    }
    const effectiveSize = sizePx !== undefined ? Number(sizePx) : rec.sizePx;
    // Explicit per-call variations win; otherwise the face record's own
    // (openFace-established) list applies. `undefined` means "use the
    // record's"; an explicit empty/null canonicalizes back to the record's
    // only when it was not provided at all (canonicalVariations -> null).
    const resolved = this._resolveResult;
    resolved.faceRec = rec;
    resolved.sizePx = effectiveSize;
    resolved.variations = callVariations !== undefined && callVariations !== null ? callVariations : undefined;
    return resolved;
  }

  /**
   * 读取字体度量（归一化 { unitsPerEm, ascent, descent, lineGap }）。
   * 支持三种调用形态：
   *   fontMetrics(faceOrSpec)                     // openFace 句柄 / { family, sizePx } 描述 / 省略（默认 face）
   *   fontMetrics(fontBytes, { fontSizePx, faceIndex }) // 临时解析字节：不注册 face、不改默认 face / 已注册表
   *   fontMetrics(unitsPerEm, ascent, descent, lineGap) // 纯数值归一化（ascent/descent 取绝对值）
   * 说明：fontMetrics(faceOrSpec) 返回的 ascent/descent/lineGap 是 px 值（按 face 的 sizePx）；
   * 临时解析字节会覆写 wasm 全局已加载 face，因此解析后立即失效共享缓存，后续查询自动按需重解析真实 face。
   */
  fontMetrics(faceOrBytes, maybeOptions, maybeDescent, maybeLineGap) {
    this._assertAlive();
    if (arguments.length >= 4
      && typeof faceOrBytes === 'number'
      && typeof maybeOptions === 'number'
      && typeof maybeDescent === 'number'
      && typeof maybeLineGap === 'number') {
      return normalizeMetricTuple(faceOrBytes, maybeOptions, maybeDescent, maybeLineGap);
    }
    if (isByteSource(faceOrBytes)) {
      const bytes = toUint8Array(faceOrBytes, 'fontBytes');
      if (bytes.byteLength === 0) {
        throw new FontShaperError('fontBytes must not be empty', FONT_SHAPER_ERROR.INVALID_FONT_BYTES);
      }
      const { faceIndex, sizePx, variationsInput } = resolveFaceOptions(maybeOptions);
      const tempWeight = maybeOptions && typeof maybeOptions === 'object' ? normalizeWeight(maybeOptions.weight) : 400;
      const tempVariations = effectiveVariationsFor(variationsInput, tempWeight);
      const tempRec = {
        id: allocateFaceId(),
        bytes,
        faceIndex,
        family: 'metrics-temp',
        familyKey: '',
        weight: tempWeight,
        style: 'normal',
        sizePx,
        metricsBySize: new Map(),
        variations: tempVariations,
        variationKey: variationKeyOf(tempVariations),
        wghtApplied: false,
      };
      // 不 push 到 this._faces、不改 this._defaultFace / this.face
      const m = this._ensureFaceSize(tempRec, sizePx);
      // 临时解析覆写了 wasm 全局 face 状态：清空共享加载标记，后续对已注册 face 的查询会自动重解析
      this._shared.loaded = false;
      this._shared.faceId = null;
      this._shared.sizePx = null;
      this._shared.variationKey = '';
      return {
        unitsPerEm: m.unitsPerEm,
        ascent: m.ascent,
        descent: m.descent,
        lineGap: m.lineGap,
      };
    }
    const m = this.getMetrics(faceOrBytes);
    return {
      unitsPerEm: m.unitsPerEm,
      ascent: m.ascent,
      descent: m.descent,
      lineGap: m.lineGap,
    };
  }

  getMetrics(faceOrSpec) {
    this._assertAlive();
    const { faceRec, sizePx, variations } = this._resolveFace(faceOrSpec);
    const mKey = metricsCacheKey(sizePx, variations !== undefined ? variationKeyOf(variations) : (faceRec.variationKey || ''));
    // metricsBySize 已是该 (faceRec, sizePx, variations) 解析结果的快照；命中时无需触碰 wasm 当前 metrics
    let metrics = faceRec.metricsBySize.get(mKey);
    if (metrics) {
      faceRec.metricsBySize.delete(mKey);
      faceRec.metricsBySize.set(mKey, metrics);
    } else {
      metrics = this._ensureFaceSize(faceRec, sizePx, variations);
    }
    const handle = faceOrSpec && typeof faceOrSpec === 'object' && !faceOrSpec[FACE_REC] ? faceOrSpec : null;
    return {
      ...metrics,
      family: handle && handle.family !== undefined ? handle.family : faceRec.family,
      fontFamily: handle && handle.fontFamily !== undefined ? handle.fontFamily : faceRec.family,
      // 返回实际选中 face 的数值 weight 与归一 style（而非未归一的 'bold' / 'ITALIC' 请求串），
      // 使调用方（如 font-synthesis 合成判定）能可靠比较目标 face 与请求字重/样式。
      weight: faceRec.weight,
      style: faceRec.style,
    };
  }

  getAdvance(faceOrCodePoint, maybeCodePoint) {
    this._assertAlive();
    let faceTarget;
    let cpInput;
    if (arguments.length >= 2) {
      // 支持 (face, codePoint) 与 (codePoint, font) 两种参数顺序
      const firstIsCp = typeof faceOrCodePoint === 'number'
        || (typeof faceOrCodePoint === 'string' && isSingleCodePointString(faceOrCodePoint));
      const secondIsFaceLike = maybeCodePoint && typeof maybeCodePoint === 'object';
      if (firstIsCp && secondIsFaceLike) {
        // (codePoint, face)：face 可以是 font spec 对象，也可以是 openFace 返回的句柄（含 FACE_REC 内部记录）
        cpInput = faceOrCodePoint;
        faceTarget = maybeCodePoint;
      } else {
        faceTarget = faceOrCodePoint;
        cpInput = maybeCodePoint;
      }
    } else {
      cpInput = faceOrCodePoint;
    }
    const cp = normalizeCodePoint(cpInput);
    if (cp < 0) {
      throw new FontShaperError(`invalid codePoint ${String(cpInput)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    }
    const { faceRec, sizePx, variations } = this._resolveFace(faceTarget);
    const vKey = variations !== undefined ? variationKeyOf(variations) : (faceRec.variationKey || '');
    // wasm 只有一个全局 metrics 槽，跨 face/字号交替查询若每次都切回会重跑整份字体解析；
    // fs_advance_of 对给定 (bytes, faceIndex, sizePx, variations, cp) 是纯函数，
    // 缓存其精确 f32 返回值逐位一致（M1022：key 含 variationKey 防 wght 碰撞）。
    const cache = faceRec.advanceCache || (faceRec.advanceCache = new Map());
    const key = advanceKeyFor(faceRec, sizeKeyPrefixFor(this, sizePx), variationKeySuffixFor(this, vKey), cp);
    const hit = cache.get(key);
    if (hit !== undefined) {
      // A cached value stays correct, but with variations in play the wasm
      // resident instance must match this (face, size, variations) triple
      // before any later uncached query reads it, so re-ensure on mismatch
      // (exact-triple hits stay a cheap hash check). Pure-static workloads
      // (no variations requested or resident) keep the zero-cost fast path.
      if (vKey || (this._shared.variationKey || '')) this._ensureFaceSize(faceRec, sizePx, variations);
      return hit;
    }
    this._ensureFaceSize(faceRec, sizePx, variations);
    const value = this._exportFns().fs_advance_of(cp >>> 0);
    boundedCachePut(cache, key, value, ADVANCE_QUERY_CACHE_LIMIT);
    return value;
  }

  glyphAdvance(faceOrCodePoint, maybeCodePoint) {
    return arguments.length >= 2
      ? this.getAdvance(faceOrCodePoint, maybeCodePoint)
      : this.getAdvance(faceOrCodePoint);
  }

  getAdvances(faceOrCodePoints, maybeCodePoints, maybeOut) {
    this._assertAlive();
    let faceTarget;
    let cpsIterable;
    let out;
    if (arguments.length >= 3 || (arguments.length === 2 && this._looksLikeFaceArg(faceOrCodePoints, maybeCodePoints))) {
      faceTarget = faceOrCodePoints;
      cpsIterable = maybeCodePoints;
      out = maybeOut;
    } else {
      cpsIterable = faceOrCodePoints;
      out = maybeCodePoints;
    }
    const { faceRec, sizePx, variations } = this._resolveFace(faceTarget);
    const vKey = variations !== undefined ? variationKeyOf(variations) : (faceRec.variationKey || '');
    const cache = faceRec.advanceCache || (faceRec.advanceCache = new Map());
    const keyPrefix = sizeKeyPrefixFor(this, sizePx);
    const keySuffix = variationKeySuffixFor(this, vKey);

    const cps = this._cpScratch;
    let count = 0;
    if (typeof cpsIterable === 'string') {
      const len = cpsIterable.length;
      for (let i = 0; i < len;) {
        const cp = cpsIterable.codePointAt(i);
        cps[count++] = cp;
        i += cp > 0xffff ? 2 : 1;
      }
    } else if (Array.isArray(cpsIterable) || cpsIterable instanceof Int32Array || cpsIterable instanceof Uint32Array) {
      const len = cpsIterable.length;
      for (let i = 0; i < len; i += 1) {
        const item = cpsIterable[i];
        const cp = normalizeCodePoint(item);
        if (cp < 0) throw new FontShaperError(`invalid codePoint ${String(item)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
        cps[count++] = cp;
      }
    } else if (cpsIterable != null && typeof cpsIterable[Symbol.iterator] === 'function') {
      for (const item of cpsIterable) {
        const cp = normalizeCodePoint(item);
        if (cp < 0) throw new FontShaperError(`invalid codePoint ${String(item)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
        cps[count++] = cp;
      }
    } else {
      throw new FontShaperError('getAdvances requires an iterable or string of code points', FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    }

    // Fully-cached batches skip the wasm round-trip entirely (M52 round 2):
    // fs_fill_advances always re-stages codepoints + recomputes even when
    // every (size, cp, variations) key is already in advanceCache. Serving
    // from cache is bit-identical (values are the exact cached f32 returns)
    // and leaves the shared wasm state untouched — the `loaded` resident
    // face is preserved exactly as the fill path does. The resident-triple
    // re-ensure mirrors getAdvance's hit path: with variations in play the
    // wasm instance is re-ensured so a later uncached fill reads the right
    // outline instance. Partial hits still fill the whole batch in wasm
    // (fill semantics are all-or-nothing per call) and refresh the cache.
    const suppliedOut = out instanceof Float32Array ? out : null;
    const result = suppliedOut !== null ? suppliedOut : new Float32Array(count);
    let allCached = count > 0 && result.length >= count;
    if (allCached) {
      // All-cached batches write the exact cached f32 results straight into the
      // returned array: no intermediate scratch buffer, no second copy, and the
      // wasm input buffer stays untouched.
      for (let i = 0; i < count; i += 1) {
        const hit = cache.get(advanceKeyFor(faceRec, keyPrefix, keySuffix, cps[i]));
        if (hit === undefined) { allCached = false; break; }
        if (suppliedOut === null) result[i] = hit;
      }
      if (allCached && suppliedOut !== null) {
        for (let i = 0; i < count; i += 1) {
          suppliedOut[i] = cache.get(advanceKeyFor(faceRec, keyPrefix, keySuffix, cps[i]));
        }
      }
      if (allCached) {
        if (vKey || (this._shared.variationKey || '')) this._ensureFaceSize(faceRec, sizePx, variations);
        return result;
      }
    }
    this._ensureFaceSize(faceRec, sizePx, variations);
    const byteCount = count * 4;
    // fs_fill_advances 固定从 input[0..count*4] 读码点且绝不改写 wasm 的已解析 metrics：
    // 只需在覆写了字节时把 inputOwner 标为 'cps'（下次真正 fs_parse_face 前会重写 face 字节），
    // 绝不清 loaded/faceId/sizePx——下一次同 face+size 的单字 getAdvance/getKern 直接命中驻留 face。
    if (byteCount > 0) {
      cps.length = count;
      this._stageInputCodePoints(cps);
      this._shared.inputOwner = 'cps';
      this._shared.inputByteLength = 0;
    }

    const fns = this._exportFns();
    const writtenRaw = fns.fs_fill_advances(count >>> 0) >>> 0;
    const written = Math.min(writtenRaw, count);
    const outPtr = fns.fs_output_ptr() >>> 0;
    if (result.length < written) {
      throw new FontShaperError(`output Float32Array length ${result.length} < ${written}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    }
    if (suppliedOut === null && written < count) {
      // A partial miss may have left cached hits in the fresh result before the
      // wasm fill; keep the unfilled tail zeroed like a fresh output array.
      for (let i = written; i < count; i += 1) result[i] = 0;
    }
    this._readOutputFloats(result, outPtr, written);
    if (written > 0) {
      for (let i = 0; i < written; i += 1) {
        const key = advanceKeyFor(faceRec, keyPrefix, keySuffix, cps[i]);
        if (cache.has(key)) continue;
        if (cache.size >= ADVANCE_QUERY_CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, result[i]);
      }
    }
    return result;
  }

  _looksLikeFaceArg(a, b) {
    if (a && typeof a === 'object' && a[FACE_REC]) return true;
    if (a && typeof a === 'object' && !ArrayBuffer.isView(a) && !(a instanceof Array) && !(a instanceof Set) && typeof a[Symbol.iterator] !== 'function') {
      return Boolean(a.family !== undefined || a.fontFamily !== undefined || a.sizePx !== undefined);
    }
    return false;
  }

  getKern(faceOrLeft, aOrRight, maybeRight) {
    this._assertAlive();
    const hasFaceArg = arguments.length >= 3;
    const faceTarget = hasFaceArg ? faceOrLeft : undefined;
    const leftInput = hasFaceArg ? aOrRight : faceOrLeft;
    const rightInput = hasFaceArg ? maybeRight : aOrRight;
    const left = normalizeCodePoint(leftInput);
    const right = normalizeCodePoint(rightInput);
    if (left < 0 || right < 0) {
      throw new FontShaperError(`invalid kerning code points: ${String(leftInput)}, ${String(rightInput)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    }
    const { faceRec, sizePx, variations } = this._resolveFace(faceTarget);
    const vKey = variations !== undefined ? variationKeyOf(variations) : (faceRec.variationKey || '');
    const cache = faceRec.kernCache || (faceRec.kernCache = new Map());
    const key = kernKeyFor(faceRec, sizeKeyPrefixFor(this, sizePx), variationKeySuffixFor(this, vKey), left, right);
    const hit = cache.get(key);
    if (hit !== undefined) {
      if (vKey || (this._shared.variationKey || '')) this._ensureFaceSize(faceRec, sizePx, variations);
      return hit;
    }
    this._ensureFaceSize(faceRec, sizePx, variations);
    const value = this._exportFns().fs_kern_of(left >>> 0, right >>> 0);
    boundedCachePut(cache, key, value, KERN_QUERY_CACHE_LIMIT);
    return value;
  }

  kern(faceOrLeft, aOrRight, maybeRight) {
    if (arguments.length >= 3) return this.getKern(faceOrLeft, aOrRight, maybeRight);
    return this.getKern(faceOrLeft, aOrRight);
  }

  getKerning(faceOrLeft, aOrRight, maybeRight) {
    if (arguments.length >= 3) return this.getKern(faceOrLeft, aOrRight, maybeRight);
    return this.getKern(faceOrLeft, aOrRight);
  }

  checkShaping(faceOrCodePoints, maybeCodePoints) {
    this._assertAlive();
    const hasFaceArg = arguments.length >= 2;
    const faceTarget = hasFaceArg ? faceOrCodePoints : undefined;
    const input = hasFaceArg ? maybeCodePoints : faceOrCodePoints;
    const { faceRec, sizePx, variations } = this._resolveFace(faceTarget);
    this._ensureFaceSize(faceRec, sizePx, variations);

    const cps = this._cpScratch;
    let count = 0;
    if (typeof input === 'string') {
      const len = input.length;
      for (let i = 0; i < len;) {
        const cp = input.codePointAt(i);
        cps[count++] = cp;
        i += cp > 0xffff ? 2 : 1;
      }
    } else if (Array.isArray(input) || input instanceof Int32Array || input instanceof Uint32Array) {
      const len = input.length;
      for (let i = 0; i < len; i += 1) {
        const item = input[i];
        const cp = normalizeCodePoint(item);
        if (cp < 0) throw new FontShaperError(`invalid codePoint ${String(item)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
        cps[count++] = cp;
      }
    } else {
      for (const item of input) {
        const cp = normalizeCodePoint(item);
        if (cp < 0) throw new FontShaperError(`invalid codePoint ${String(item)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
        cps[count++] = cp;
      }
    }
    const fn = this._exportFns().fs_check_shaping;
    if (typeof fn !== 'function') return { code: 0, ok: true, reason: 'ok' };

    const byteCount = count * 4;
    if (byteCount > 0) {
      cps.length = count;
      this._stageInputCodePoints(cps);
      this._shared.inputOwner = 'cps';
      this._shared.inputByteLength = 0;
    }
    // fs_check_shaping 在 Rust 中是 &self 只读调用，不改写已解析 metrics，无需失效 loaded
    const code = fn(count >>> 0);
    return { code, ok: code === SHAPING_OK, reason: shapingReasonForCode(code) };
  }

  /**
   * 导出纯 FontMetricsProvider 接口，直接传给 layoutText({ metricsProvider })。
   * defaults 可带 fallbackFamilies / fallbacks / fallbackFamily 回退链：主 family 未注册时按链依次回退（见 _resolveFace）。
   */
  toMetricsProvider(defaults = {}) {
    const shaper = this;
    const defaultFamily = defaults.family;
    const defaultSizePx = defaults.sizePx !== undefined ? defaults.sizePx : defaults.fontSizePx;
    // Captured by reference on purpose: the pre-memo code re-read this chain
    // on every call, so in-place mutation (array element writes/pushes, or
    // reassignment of fallbackFamily/fallbacks on the defaults bag) must be
    // honored by the memo fingerprints below.
    const captureDefaultFallbacks = () => (defaults.fallbackFamilies !== undefined
      ? defaults.fallbackFamilies
      : (defaults.fallbacks !== undefined ? defaults.fallbacks : defaults.fallbackFamily));
    let defaultFallbacks = captureDefaultFallbacks();
    const defaultVariations = defaults.variations !== undefined ? defaults.variations : undefined;
    if (defaultVariations !== undefined) canonicalVariations(defaultVariations, 'defaults.variations');
    // computeTarget merges the captured defaults chain into every per-face
    // target, so the chain value is part of the target memo's validity:
    // fingerprint it (refreshed when an entry is recomputed) instead of
    // trusting the captured reference, so in-place mutation of the caller's
    // defaults array re-resolves exactly as the pre-memo code did.
    let defaultFallbacksFp = chainValueFingerprint(defaultFallbacks, 'defaults.fallbackFamilies');
    // Default-target memo: with no face argument the resolved target is a pure
    // function of the fixed defaults (plus null/undefined for sizePx), so
    // build it once instead of per query.
    let defaultTargetUndefined = null;
    let defaultTargetNull = null;
    // Per-face-object target memo keyed by the face bag identity with a field
    // fingerprint: layoutText creates a fresh face object per layout call, so
    // the merged fallback-chain spread + Set dedupe runs once per call instead
    // of per code point, while any field change invalidates the entry.
    const targetCache = new WeakMap();
    const computeTarget = (face) => {
      // M913: inject the configured fallback chain alongside any
      // caller chain (caller names first) so complete-list callers
      // keep the full resolved chain after resolveTarget.
      const callerChain = [];
      const collect = (value, label) => {
        if (value === undefined || value === null) return;
        for (const name of fallbackFamilyList(value, label)) callerChain.push(name);
      };
      collect(face.familyList, 'face.familyList');
      collect(face.fallbackFamilies, 'face.fallbackFamilies');
      collect(face.fallbacks, 'face.fallbacks');
      collect(face.fallbackFamily, 'face.fallbackFamily');
      if (defaultFallbacks !== undefined || callerChain.length > 0) {
        const merged = [];
        const seen = new Set();
        const defaultsChain = defaultFallbacks !== undefined && defaultFallbacks !== null
          ? fallbackFamilyList(defaultFallbacks, 'defaults.fallbackFamilies')
          : [];
        for (const name of [...callerChain, ...defaultsChain]) {
          const key = normalizeFontFamilyKey(name);
          if (key && !seen.has(key)) {
            seen.add(key);
            merged.push(name);
          }
        }
        return { ...face, familyList: merged, fallbackFamilies: merged };
      }
      if (defaultVariations !== undefined && face.variations === undefined) {
        return { ...face, variations: defaultVariations };
      }
      return face;
    };
    const fingerprintValid = (entry, face) => entry.family === face.family
      && entry.fontFamily === face.fontFamily
      && entry.weight === face.weight
      && entry.style === face.style
      && entry.fontStyle === face.fontStyle
      && entry.sizePx === face.sizePx
      && entry.fontSizePx === face.fontSizePx
      && entry.fontSize === face.fontSize
      && chainFieldMatches(entry.familyListFp, entry.familyList, face.familyList, 'face.familyList')
      && chainFieldMatches(entry.fallbackFamiliesFp, entry.fallbackFamilies, face.fallbackFamilies, 'face.fallbackFamilies')
      && chainFieldMatches(entry.fallbacksFp, entry.fallbacks, face.fallbacks, 'face.fallbacks')
      && chainFieldMatches(entry.fallbackFamilyFp, entry.fallbackFamily, face.fallbackFamily, 'face.fallbackFamily')
      && chainFieldMatches(entry.defaultFallbacksFp, entry.defaultFallbacksRef, defaultFallbacks, 'defaults.fallbackFamilies')
      && entry.variations === face.variations
      && entry.epoch === shaper._facesEpoch;
    const resolveTarget = (face) => {
      if (face !== undefined && face !== null) {
        if (typeof face === 'object' && !face[FACE_REC]) {
          const hasChainFields = (face.familyList !== undefined && face.familyList !== null)
            || (face.fallbackFamilies !== undefined && face.fallbackFamilies !== null)
            || (face.fallbacks !== undefined && face.fallbacks !== null)
            || (face.fallbackFamily !== undefined && face.fallbackFamily !== null);
          const needsDefaultVariations = defaultVariations !== undefined && face.variations === undefined;
          // The defaults chain is re-captured per call so reassignment on the
          // defaults bag (and in-place array mutation) is honored.
          defaultFallbacks = captureDefaultFallbacks();
          // Nothing to merge or inject: the bag already is the target (the
          // overwhelmingly common case for layoutText faces), so skip the
          // per-bag memo bookkeeping entirely.
          if (!hasChainFields && defaultFallbacks === undefined && !needsDefaultVariations) return face;
          const entry = targetCache.get(face);
          if (entry && fingerprintValid(entry, face)) return entry.target;
          const target = computeTarget(face);
          // The defaults chain may have been mutated in place since the
          // provider snapshot; refresh the fingerprint so the new entry
          // stays valid until the next mutation.
          defaultFallbacksFp = chainValueFingerprint(defaultFallbacks, 'defaults.fallbackFamilies');
          targetCache.set(face, {
            target,
            family: face.family,
            fontFamily: face.fontFamily,
            weight: face.weight,
            style: face.style,
            fontStyle: face.fontStyle,
            sizePx: face.sizePx,
            fontSizePx: face.fontSizePx,
            fontSize: face.fontSize,
            familyList: face.familyList,
            familyListFp: chainValueFingerprint(face.familyList, 'face.familyList'),
            fallbackFamilies: face.fallbackFamilies,
            fallbackFamiliesFp: chainValueFingerprint(face.fallbackFamilies, 'face.fallbackFamilies'),
            fallbacks: face.fallbacks,
            fallbacksFp: chainValueFingerprint(face.fallbacks, 'face.fallbacks'),
            fallbackFamily: face.fallbackFamily,
            fallbackFamilyFp: chainValueFingerprint(face.fallbackFamily, 'face.fallbackFamily'),
            defaultFallbacksRef: defaultFallbacks,
            defaultFallbacksFp,
            variations: face.variations,
            epoch: shaper._facesEpoch,
          });
          return target;
        }
        return face;
      }
      if (defaultFamily !== undefined) {
        if (face === null) {
          if (defaultTargetNull) return defaultTargetNull;
          const target = { family: defaultFamily, sizePx: defaultSizePx !== undefined ? defaultSizePx : null };
          if (defaultFallbacks !== undefined) target.fallbackFamilies = defaultFallbacks;
          if (defaultVariations !== undefined) target.variations = defaultVariations;
          defaultTargetNull = target;
          return target;
        }
        if (defaultTargetUndefined) return defaultTargetUndefined;
        const target = { family: defaultFamily, sizePx: defaultSizePx !== undefined ? defaultSizePx : undefined };
        if (defaultFallbacks !== undefined) target.fallbackFamilies = defaultFallbacks;
        if (defaultVariations !== undefined) target.variations = defaultVariations;
        defaultTargetUndefined = target;
        return target;
      }
      return undefined;
    };
    return {
      hasKerning: true,
      getAdvance(face, codePoint) {
        return shaper.getAdvance(resolveTarget(face), codePoint);
      },
      getKern(face, leftCp, rightCp) {
        return shaper.getKern(resolveTarget(face), leftCp, rightCp);
      },
      getMetrics(face) {
        return shaper.getMetrics(resolveTarget(face));
      },
    };
  }

  _chainRecordsFor(face, configuredChainFamilies) {
    const names = [];
    const seen = new Set();
    const pushName = (name) => {
      const key = normalizeFontFamilyKey(name);
      if (key && !seen.has(key)) {
        seen.add(key);
        names.push(name);
      }
    };
    if (face !== undefined && face !== null) {
      for (const name of fallbackFamilyList(face, 'face')) pushName(name);
      const fbTarget = typeof face === 'object' ? face : null;
      if (fbTarget) {
        const rawFb = fbTarget.fallbackFamilies !== undefined
          ? fbTarget.fallbackFamilies
          : (fbTarget.fallbacks !== undefined ? fbTarget.fallbacks : fbTarget.fallbackFamily);
        if (rawFb !== undefined && rawFb !== null) {
          for (const name of fallbackFamilyList(rawFb, 'face fallback chain')) pushName(name);
        }
      }
    }
    for (const name of configuredChainFamilies || []) pushName(name);
    if (names.length === 0 && this._defaultFace) pushName(this._defaultFace.family);
    const isObjectFace = face !== null && typeof face === 'object';
    const wantWeight = isObjectFace && face.weight !== undefined ? normalizeWeight(face.weight) : undefined;
    const wantStyle = isObjectFace && (face.style !== undefined || face.fontStyle !== undefined)
      ? normalizeStyle(face.style !== undefined ? face.style : face.fontStyle)
      : undefined;
    const records = [];
    const seenRec = new Set();
    for (const name of names) {
      const key = normalizeFontFamilyKey(name);
      const candidates = this._faces.filter((rec) => rec.familyKey === key);
      if (candidates.length === 0) continue;
      const rec = pickBestFace(candidates, wantWeight, wantStyle);
      if (rec && !seenRec.has(rec.id)) {
        seenRec.add(rec.id);
        records.push(rec);
      }
    }
    return records;
  }

  _faceDescriptorFor(rec, face) {
    const isObjectFace = face !== null && typeof face === 'object';
    let sizePx = rec.sizePx;
    if (isObjectFace) {
      const rawSize = face.sizePx !== undefined ? face.sizePx
        : (face.fontSizePx !== undefined ? face.fontSizePx : face.fontSize);
      if (rawSize !== undefined && rawSize !== null) {
        const n = Number(rawSize);
        if (Number.isFinite(n) && n > 0) sizePx = n;
      }
    }
    const descriptor = { family: rec.family, weight: rec.weight, style: rec.style, sizePx };
    // M1022: carry the face record's variation list (or a caller-supplied
    // per-call list) so downstream getAdvance/getMetrics resolve to the
    // same wght instance the record was opened with.
    const source = isObjectFace && face.variations !== undefined ? face.variations : rec.variations;
    if (source) {
      descriptor.variations = Array.isArray(source)
        ? source.map((pair) => ({ tag: pair.tag, value: pair.value }))
        : source;
    }
    return descriptor;
  }

  /**
   * Per-code-point fallback metrics provider (M913). `options.coverage` must
   * expose `hasCodePoint(faceDescriptor, codePoint)` returning true/false
   * (sync), false, or null/throw for unknown (treated as covered by that
   * face, mirroring air-font-stack). `options.chainFamilies` (aliases
   * `families` / `familyList` / `chain`) appends configured families after
   * the requested face list; `options.fallbackFace` is used when no chain
   * face covers a code point (default: chain head, i.e. .notdef advance).
   * getAdvance/getKern/getMetrics keep the standard provider shape;
   * resolveForCodePoint / segmentText expose fontId + face handle.
   */
  toFallbackMetricsProvider(options = {}) {
    this._assertAlive();
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new FontShaperError('toFallbackMetricsProvider expects an options object', FONT_SHAPER_ERROR.INVALID_FALLBACK_OPTIONS);
    }
    const coverage = options.coverage;
    if (!coverage || typeof coverage !== 'object' || typeof coverage.hasCodePoint !== 'function') {
      throw new FontShaperError('toFallbackMetricsProvider requires options.coverage.hasCodePoint(face, codePoint)', FONT_SHAPER_ERROR.INVALID_COVERAGE);
    }
    const chainInput = options.chainFamilies !== undefined ? options.chainFamilies
      : (options.families !== undefined ? options.families
        : (options.familyList !== undefined ? options.familyList : options.chain));
    const configuredChain = chainInput === undefined || chainInput === null
      ? []
      : fallbackFamilyList(chainInput, 'options.chainFamilies');
    // M913: with no explicit chain, registered faces form the coverage
    // chain in registration order (primary first), so a single registered
    // Latin face plus a registered CJK face still routes CJK code points
    // without re-listing families per call.
    const autoChain = options.autoChain !== false;
    const resolveRecordsWithAuto = (face) => {
      const records = shaper._chainRecordsFor(face, configuredChain);
      if (autoChain && configuredChain.length === 0) {
        const seen = new Set(records.map((rec) => rec.id));
        for (const rec of shaper._faces) {
          if (!seen.has(rec.id)) {
            seen.add(rec.id);
            records.push(rec);
          }
        }
      }
      return records;
    };
    const fallbackFaceInput = options.fallbackFace;
    const mustCover = options.mustCover === true;
    const shaper = this;

    const resolveRecords = resolveRecordsWithAuto;

    // Chain memo keyed by the face value with a field fingerprint (objects via
    // WeakMap, primitives via a small value-keyed Map): re-resolving the chain
    // per code point re-ran _chainRecordsFor (family parsing + filters) for
    // every query. Any face field change or face-list change (epoch) misses.
    // Per-code-point resolutions live in signature-keyed maps shared across
    // face bags with the same record chain + effective size, so repeated
    // layoutText calls (fresh face bag each call) keep the memo hits while a
    // different size/variation set still re-runs coverage.
    const recordEntriesByFace = new WeakMap();
    const recordEntriesByPrimitive = new Map();
    const resolutionMaps = new Map();
    const RESOLUTION_MAP_LIMIT = 128;
    const PRIMITIVE_ENTRY_LIMIT = 64;
    const buildRecordEntry = (face) => {
      const records = resolveRecords(face);
      let idsKey = '';
      for (let i = 0; i < records.length; i += 1) idsKey += (i > 0 ? ',' : '') + records[i].id;
      let resolutionMap = null;
      if (!face || typeof face !== 'object' || face.variations === undefined) {
        const rawSize = face && typeof face === 'object'
          ? (face.sizePx !== undefined ? face.sizePx : (face.fontSizePx !== undefined ? face.fontSizePx : face.fontSize))
          : '';
        const sig = `${idsKey}|${rawSize === undefined ? '' : String(rawSize)}`;
        resolutionMap = resolutionMaps.get(sig);
        if (resolutionMap === undefined) {
          resolutionMap = new Map();
          if (resolutionMaps.size >= RESOLUTION_MAP_LIMIT) resolutionMaps.clear();
          resolutionMaps.set(sig, resolutionMap);
        }
      } else {
        resolutionMap = new Map();
      }
      const isObj = face !== null && typeof face === 'object';
      return {
        records,
        resolutionMap,
        descByRecId: new Map(),
        family: isObj ? face.family : undefined,
        fontFamily: isObj ? face.fontFamily : undefined,
        weight: isObj ? face.weight : undefined,
        style: isObj ? face.style : undefined,
        fontStyle: isObj ? face.fontStyle : undefined,
        sizePx: isObj ? face.sizePx : undefined,
        fontSizePx: isObj ? face.fontSizePx : undefined,
        fontSize: isObj ? face.fontSize : undefined,
        familyList: isObj ? face.familyList : undefined,
        familyListFp: isObj ? chainValueFingerprint(face.familyList, 'face.familyList') : undefined,
        fontFamilyList: isObj ? face.fontFamilyList : undefined,
        fontFamilyListFp: isObj ? chainValueFingerprint(face.fontFamilyList, 'face.fontFamilyList') : undefined,
        families: isObj ? face.families : undefined,
        familiesFp: isObj ? chainValueFingerprint(face.families, 'face.families') : undefined,
        chain: isObj ? face.chain : undefined,
        chainFp: isObj ? chainValueFingerprint(face.chain, 'face.chain') : undefined,
        fontFamilies: isObj ? face.fontFamilies : undefined,
        fontFamiliesFp: isObj ? chainValueFingerprint(face.fontFamilies, 'face.fontFamilies') : undefined,
        fontFamilyCss: isObj ? face.fontFamilyCss : undefined,
        familyCss: isObj ? face.familyCss : undefined,
        name: isObj ? face.name : undefined,
        fallbackFamilies: isObj ? face.fallbackFamilies : undefined,
        fallbackFamiliesFp: isObj ? chainValueFingerprint(face.fallbackFamilies, 'face.fallbackFamilies') : undefined,
        fallbacks: isObj ? face.fallbacks : undefined,
        fallbacksFp: isObj ? chainValueFingerprint(face.fallbacks, 'face.fallbacks') : undefined,
        fallbackFamily: isObj ? face.fallbackFamily : undefined,
        fallbackFamilyFp: isObj ? chainValueFingerprint(face.fallbackFamily, 'face.fallbackFamily') : undefined,
        variations: isObj ? face.variations : undefined,
        epoch: shaper._facesEpoch,
        primitiveKey: isObj ? undefined : `${typeof face}:${String(face)}`,
      };
    };
    const recordEntryValid = (entry, face) => entry.epoch === shaper._facesEpoch
      && (typeof face === 'object' && face !== null ? (
        entry.family === face.family
        && entry.fontFamily === face.fontFamily
        && entry.weight === face.weight
        && entry.style === face.style
        && entry.fontStyle === face.fontStyle
        && entry.sizePx === face.sizePx
        && entry.fontSizePx === face.fontSizePx
        && entry.fontSize === face.fontSize
        && chainFieldMatches(entry.familyListFp, entry.familyList, face.familyList, 'face.familyList')
        && chainFieldMatches(entry.fontFamilyListFp, entry.fontFamilyList, face.fontFamilyList, 'face.fontFamilyList')
        && chainFieldMatches(entry.familiesFp, entry.families, face.families, 'face.families')
        && chainFieldMatches(entry.chainFp, entry.chain, face.chain, 'face.chain')
        && chainFieldMatches(entry.fontFamiliesFp, entry.fontFamilies, face.fontFamilies, 'face.fontFamilies')
        && entry.fontFamilyCss === face.fontFamilyCss
        && entry.familyCss === face.familyCss
        && entry.name === face.name
        && chainFieldMatches(entry.fallbackFamiliesFp, entry.fallbackFamilies, face.fallbackFamilies, 'face.fallbackFamilies')
        && chainFieldMatches(entry.fallbacksFp, entry.fallbacks, face.fallbacks, 'face.fallbacks')
        && chainFieldMatches(entry.fallbackFamilyFp, entry.fallbackFamily, face.fallbackFamily, 'face.fallbackFamily')
        && entry.variations === face.variations
      ) : entry.primitiveKey === `${typeof face}:${String(face)}`);
    const resolveRecordEntry = (face) => {
      if (face !== null && typeof face === 'object') {
        const entry = recordEntriesByFace.get(face);
        if (entry && recordEntryValid(entry, face)) return entry;
        const next = buildRecordEntry(face);
        recordEntriesByFace.set(face, next);
        return next;
      }
      const primitiveKey = `${typeof face}:${String(face)}`;
      const cached = recordEntriesByPrimitive.get(primitiveKey);
      if (cached && recordEntryValid(cached, face)) return cached;
      const next = buildRecordEntry(face);
      if (recordEntriesByPrimitive.size >= PRIMITIVE_ENTRY_LIMIT) recordEntriesByPrimitive.clear();
      recordEntriesByPrimitive.set(primitiveKey, next);
      return next;
    };
    const cachedDescriptor = (entry, rec, face) => {
      let descriptor = entry.descByRecId.get(rec.id);
      if (descriptor === undefined) {
        descriptor = shaper._faceDescriptorFor(rec, face);
        entry.descByRecId.set(rec.id, descriptor);
      }
      return descriptor;
    };

    const verdictOf = (rec, descriptor, cp) => {
      let hit;
      try {
        hit = coverage.hasCodePoint(descriptor, cp);
      } catch (_coverageError) {
        return null;
      }
      if (hit === true) return true;
      if (hit === false) return false;
      return null;
    };

    const resolveFor = (face, cpInput) => {
      const cp = normalizeCodePoint(cpInput);
      const entry = resolveRecordEntry(face);
      const records = entry.records;
      if (cp < 0) {
        const head = records[0] || null;
        return { codePoint: cpInput, face: head ? head.handle : null, fontId: head ? faceFontId(head) : null, covered: false, faceRec: head };
      }
      const cached = entry.resolutionMap.get(cp);
      if (cached) return cached;
      let picked = null;
      let covered = false;
      for (const rec of records) {
        const verdict = verdictOf(rec, cachedDescriptor(entry, rec, face), cp);
        if (verdict === true) {
          picked = rec;
          covered = true;
          break;
        }
        if (verdict === null) {
          picked = rec;
          covered = true;
          break;
        }
      }
      if (!picked) {
        if (fallbackFaceInput !== undefined && fallbackFaceInput !== null) {
          const fbRecords = shaper._chainRecordsFor(fallbackFaceInput, []);
          picked = fbRecords[0] || null;
        }
        if (!picked) picked = records[0] || null;
        covered = false;
      }
      const result = {
        codePoint: cp,
        face: picked ? picked.handle : null,
        fontId: picked ? faceFontId(picked) : null,
        covered,
        faceRec: picked,
      };
      if (entry.resolutionMap.size > 4096) entry.resolutionMap.clear();
      entry.resolutionMap.set(cp, result);
      return result;
    };

    const provider = {
      hasKerning: true,
      getAdvance(face, codePoint) {
        const cp = normalizeCodePoint(codePoint);
        if (cp < 0) return 0;
        const resolution = resolveFor(face, cp);
        if (!resolution.faceRec) {
          throw new FontShaperError('no face registered for the fallback chain; call openFace(fontBytes, { family }) first', FONT_SHAPER_ERROR.FACE_NOT_FOUND);
        }
        if (mustCover && !resolution.covered) {
          throw new FontShaperError(`no face in the fallback chain covers code point U+${cp.toString(16).toUpperCase()}`, FONT_SHAPER_ERROR.FACE_NOT_FOUND);
        }
        return shaper.getAdvance(cachedDescriptor(resolveRecordEntry(face), resolution.faceRec, face), cp);
      },
      getAdvanceForCodePoint(face, codePoint) {
        const cp = normalizeCodePoint(codePoint);
        if (cp < 0) return { codePoint, advance: 0, face: null, fontId: null, covered: false };
        const resolution = resolveFor(face, cp);
        if (mustCover && resolution.faceRec && !resolution.covered) {
          throw new FontShaperError(`no face in the fallback chain covers code point U+${cp.toString(16).toUpperCase()}`, FONT_SHAPER_ERROR.FACE_NOT_FOUND);
        }
        const advance = resolution.faceRec
          ? shaper.getAdvance(cachedDescriptor(resolveRecordEntry(face), resolution.faceRec, face), cp)
          : 0;
        return {
          codePoint: cp,
          advance,
          face: resolution.face,
          fontId: resolution.fontId,
          covered: resolution.covered,
        };
      },
      resolveForCodePoint(face, codePoint) {
        const cp = normalizeCodePoint(codePoint);
        if (cp < 0) return { codePoint, face: null, fontId: null, covered: false };
        const resolution = resolveFor(face, cp);
        return {
          codePoint: cp,
          face: resolution.face,
          fontId: resolution.fontId,
          covered: resolution.covered,
        };
      },
      resolveChainFaces(face) {
        return resolveRecordEntry(face).records.map((rec) => ({
          face: rec.handle,
          family: rec.family,
          fontId: faceFontId(rec),
        }));
      },
      segmentText(text, face) {
        const str = text === null || text === undefined ? '' : String(text);
        // Grapheme-safe: resolve the face by each cluster base code point
        // (combining marks / VS / ZWJ / surrogate pairs never split).
        const tracker = createGraphemeTracker();
        const runs = [];
        let index = 0;
        let clusterStart = 0;
        let clusterCp = null;
        const flush = (end) => {
          if (clusterCp === null) return;
          const resolution = resolveFor(face, clusterCp);
          const clusterText = str.slice(clusterStart, end);
          const last = runs.length > 0 ? runs[runs.length - 1] : null;
          if (last && last.faceRec === resolution.faceRec && resolution.faceRec !== null) {
            last.text += clusterText;
            last.end = end;
            for (const ch of clusterText) last.codePoints.push(ch.codePointAt(0));
            last.covered = last.covered && resolution.covered;
            return;
          }
          runs.push({
            text: clusterText,
            start: clusterStart,
            end,
            codePoints: Array.from(clusterText).map((ch) => ch.codePointAt(0)),
            face: resolution.face,
            faceRec: resolution.faceRec,
            fontId: resolution.fontId,
            covered: resolution.covered,
          });
        };
        for (const ch of str) {
          const cp = ch.codePointAt(0);
          const joined = tracker(cp);
          if (!joined) {
            flush(index);
            clusterStart = index;
            clusterCp = cp;
          }
          index += ch.length;
        }
        flush(index);
        for (let i = 0; i < runs.length; i += 1) {
          const { faceRec, ...rest } = runs[i];
          runs[i] = { ...rest, runIndex: i };
          void faceRec;
        }
        return runs;
      },
      getKern(face, leftCodePoint, rightCodePoint) {
        const left = normalizeCodePoint(leftCodePoint);
        const right = normalizeCodePoint(rightCodePoint);
        if (left < 0 || right < 0) return 0;
        const leftRes = resolveFor(face, left);
        const rightRes = resolveFor(face, right);
        if (!leftRes.faceRec || leftRes.faceRec !== rightRes.faceRec) return 0;
        const k = shaper.getKern(cachedDescriptor(resolveRecordEntry(face), leftRes.faceRec, face), left, right);
        return Number.isFinite(k) ? k : 0;
      },
      getMetrics(face) {
        const entry = resolveRecordEntry(face);
        const records = entry.records;
        const head = records[0] || null;
        if (!head) {
          throw new FontShaperError('no face registered for the fallback chain; call openFace(fontBytes, { family }) first', FONT_SHAPER_ERROR.FACE_NOT_FOUND);
        }
        return shaper.getMetrics(cachedDescriptor(entry, head, face));
      },
    };
    return provider;
  }

  dispose() {
    this._disposed = true;
    const state = this._shared;
    if (state.faceId !== null && this._faces.some((rec) => rec.id === state.faceId)) {
      state.loaded = false;
      state.faceId = null;
      state.sizePx = null;
      state.variationKey = '';
    }
    this._faces.length = 0;
    this._defaultFace = null;
    this.face = null;
    this._facesEpoch += 1;
    this._resolveCache.clear();
  }
}

/**
 * 独立构造 FontMetricsProvider（{ getAdvance(face, cp), getKern(face, a, b), getMetrics(face) }）。
 * shaperOrOptions 可以是 AirFontShaper 实例或 createFontShaper 的选项对象。
 */
export function createFontMetricsProvider(shaperOrOptions, defaults = {}) {
  const shaper = shaperOrOptions instanceof AirFontShaper ? shaperOrOptions : createFontShaper(shaperOrOptions);
  return shaper.toMetricsProvider(defaults);
}

export { AirFontShaper as FontShaper };

export default createFontShaper;
