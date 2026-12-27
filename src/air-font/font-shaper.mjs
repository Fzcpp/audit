/**
 * air-font 字体整形桥接层（纯 JS，浏览器 / 微信小游戏 / Node 通用）。
 *
 * 封装 audit-font-shaper Rust wasm ABI（fs_* 导出），同时实现可注入的 FontMetricsProvider 接口：
 *   - getAdvance(face, codePoint) -> px advance（number）；也支持 (codePoint, face) 参数顺序（face 可为句柄或描述）
 *   - getKern(face, leftCodePoint, rightCodePoint) -> px kern 调整量（number，可正可负）
 *   - getMetrics(face) -> { unitsPerEm, ascent, descent, lineGap, ... }（px，ascent/descent 均为正幅值）
 *
 * face 参数可以是 openFace 返回的 face 句柄、{ family, sizePx, weight, style } 字体描述，或省略（用当前默认 face）。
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
 */

import { createGraphemeTracker } from './grapheme-break.mjs';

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
});

const FACE_REC = Symbol('airFontFaceRecord');
const MAX_CODE_POINT = 0x10ffff;
const MAX_U32 = 0xffffffff;

// 同一份 wasm exports（同一 engine 实例 / 线性内存）可能被多个 AirFontShaper 包装共享：
// 引擎内部只有一个全局「当前已解析 face」状态，因此加载状态必须挂在 exports 对象上共享，
// 不能让各包装各自缓存「我已解析」——否则包装 A 会读到包装 B 解析的另一份字体度量。
const SHARED_WASM_STATE = new WeakMap();
let nextGlobalFaceId = 1;

function allocateFaceId() {
  const id = nextGlobalFaceId;
  nextGlobalFaceId += 1;
  return id;
}

function getSharedWasmState(exportsObj) {
  let state = SHARED_WASM_STATE.get(exportsObj);
  if (!state) {
    state = { faceId: null, sizePx: null, inputOwner: null, loaded: false };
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
  return { faceIndex, sizePx, opts };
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
  if (code === SHAPING_UNSUPPORTED_LIGATURE) return 'unsupported-ligature';
  if (code === SHAPING_UNSUPPORTED_CONTEXTUAL) return 'unsupported-contextual';
  if (code === SHAPING_OK) return 'ok';
  return 'unknown';
}

export function validateFontShaperExports(exportsObj) {
  const missing = [];
  if (!exportsObj || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')) {
    return { ok: false, missing: [...FONT_SHAPER_REQUIRED_EXPORTS] };
  }
  if (!exportsObj.memory || !exportsObj.memory.buffer) {
    missing.push('memory');
  }
  for (const name of FONT_SHAPER_REQUIRED_FUNCTIONS) {
    if (typeof exportsObj[name] !== 'function') missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}

function normalizeCodePoint(value) {
  if (typeof value === 'string' && value.length > 0) {
    const cps = Array.from(value);
    // 只接受恰好单个 code point 的字符串（'A'、'😀'）；多字符字符串如 'AV' 必须被拒绝而不是静默取首字符
    if (cps.length !== 1) return -1;
    const cp = cps[0].codePointAt(0);
    return cp !== undefined && cp <= MAX_CODE_POINT ? cp : -1;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) {
    return value;
  }
  return -1;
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

function normalizeFontFamilyKey(family) {
  if (family === undefined || family === null) return '';
  if (Array.isArray(family)) return family.length ? String(family[0]).trim().toLowerCase().replace(/^['"]|['"]$/g, '') : '';
  const first = String(family).split(',')[0].trim().replace(/^['"]|['"]$/g, '');
  return first.toLowerCase();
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

function faceFontId(faceRec) {
  return `${faceRec.family}|${faceRec.weight}|${faceRec.style}|${faceRec.faceIndex}`;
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
function fallbackFamilyKeys(target) {
  if (!target || typeof target !== 'object') return [];
  const raw = target.fallbackFamilies !== undefined
    ? target.fallbackFamilies
    : (target.fallbacks !== undefined ? target.fallbacks : target.fallbackFamily);
  if (raw === undefined || raw === null) return [];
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

export class AirFontShaper {
  constructor(exportsObj, options = {}) {
    const check = validateFontShaperExports(exportsObj);
    if (!check.ok) {
      throw new FontShaperError(`font shaper wasm missing required exports: ${check.missing.join(', ')}`, FONT_SHAPER_ERROR.MISSING_EXPORT, { missing: check.missing });
    }
    const opts = options && typeof options === 'object' ? options : {};
    const limitRaw = opts.metricsCacheLimit === undefined ? DEFAULT_METRICS_CACHE_LIMIT : Number(opts.metricsCacheLimit);
    this.metricsCacheLimit = Number.isInteger(limitRaw) && limitRaw >= 0 ? limitRaw : DEFAULT_METRICS_CACHE_LIMIT;
    this.exports = exportsObj;
    this.memory = exportsObj.memory;
    this.face = null;
    this.lastErrorCode = 0;
    this._faces = [];
    this._defaultFace = null;
    this._disposed = false;
    this._shared = getSharedWasmState(exportsObj);
  }

  _assertAlive() {
    if (this._disposed) {
      throw new FontShaperError('font shaper has been disposed', FONT_SHAPER_ERROR.DISPOSED);
    }
  }

  _writeBytesToInput(bytes) {
    const n = bytes.byteLength;
    this.exports.fs_input_ensure_capacity(n >>> 0);
    const ptr = this.exports.fs_input_ptr() >>> 0;
    const capacity = this.exports.fs_input_capacity() >>> 0;
    if (capacity < n) {
      throw new FontShaperError(`wasm input buffer capacity ${capacity} < ${n}`, FONT_SHAPER_ERROR.WASM_INSTANTIATE_FAILED);
    }
    if (n > 0) {
      new Uint8Array(this.memory.buffer, ptr, n).set(bytes);
    }
  }

  _ensureFaceSize(faceRec, sizePx) {
    if (!Number.isFinite(sizePx) || sizePx <= 0) {
      throw new FontShaperError(`fontSizePx must be a positive finite number, got ${String(sizePx)}`, FONT_SHAPER_ERROR.INVALID_FONT_SIZE);
    }
    // 加载状态挂在共享 exports（wasm engine 实例）上：同一 instance 的多个包装互相可见，绝不各自以为「已解析」
    const state = this._shared;
    const owner = `font:${faceRec.id}`;
    if (state.loaded && state.faceId === faceRec.id && state.sizePx === sizePx && state.inputOwner === owner) {
      const cached = faceRec.metricsBySize.get(sizePx);
      if (cached) {
        // LRU touch: reinsert so the bound below evicts the least-recent size.
        faceRec.metricsBySize.delete(sizePx);
        faceRec.metricsBySize.set(sizePx, cached);
        return cached;
      }
    }
    if (state.inputOwner !== owner) {
      this._writeBytesToInput(faceRec.bytes);
      state.inputOwner = owner;
    }
    state.loaded = false;
    const rc = this.exports.fs_parse_face(faceRec.faceIndex >>> 0, sizePx);
    this.lastErrorCode = rc;
    if (rc !== 0) {
      state.loaded = false;
      state.faceId = null;
      state.sizePx = null;
      state.inputOwner = null;
      throw new FontShaperError(`fs_parse_face failed with native error code ${rc}`, FONT_SHAPER_ERROR.FACE_PARSE_FAILED, {
        nativeCode: rc,
        parseErrorCode: rc,
      });
    }

    const unitsPerEm = this.exports.fs_units_per_em() >>> 0;
    const fontHash = this.exports.fs_font_hash() >>> 0;
    const ascPx = this.exports.fs_ascender_px();
    const descSignedPx = this.exports.fs_descender_px();
    const lineHeightPx = this.exports.fs_line_height_px();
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
    };
    faceRec.metricsBySize.delete(sizePx);
    faceRec.metricsBySize.set(sizePx, metrics);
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
    state.inputOwner = owner;
    state.loaded = true;
    return metrics;
  }

  /**
   * 打开字体 face。
   * openFace(fontBytes, { faceIndex=0, fontSizePx=16, family, weight, style } = {})
   * openFace({ bytes, faceIndex, fontSizePx, family, weight, style })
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
    const { faceIndex, sizePx, opts } = resolveFaceOptions(optsInput);

    const resolvedFamily = opts.family !== undefined ? opts.family : (opts.fontFamily !== undefined ? opts.fontFamily : `face-${this._faces.length + 1}`);
    const rec = {
      id: allocateFaceId(),
      bytes,
      faceIndex,
      family: resolvedFamily,
      familyKey: normalizeFontFamilyKey(resolvedFamily),
      weight: normalizeWeight(opts.weight),
      style: normalizeStyle(opts.style),
      sizePx,
      metricsBySize: new Map(),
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
    };
    Object.defineProperty(handle, FACE_REC, { value: rec, enumerable: false });
    rec.handle = handle;
    this._faces.push(rec);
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

  _resolveFace(target, sizeOverride) {
    this._assertAlive();
    let rec = null;
    let sizePx = sizeOverride;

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
      rec = null;
      const candidateKeys = [key];
      for (const fbKey of fallbackFamilyKeys(target)) {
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
    } else if (typeof target === 'number' && Number.isFinite(target)) {
      rec = this._defaultFace;
      sizePx = target;
    }

    if (!rec) {
      throw new FontShaperError('no open face; call openFace(fontBytes, options) before querying metrics', FONT_SHAPER_ERROR.NO_OPEN_FACE);
    }
    const effectiveSize = sizePx !== undefined ? Number(sizePx) : rec.sizePx;
    return { faceRec: rec, sizePx: effectiveSize };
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
      const { faceIndex, sizePx } = resolveFaceOptions(maybeOptions);
      const tempRec = {
        id: allocateFaceId(),
        bytes,
        faceIndex,
        family: 'metrics-temp',
        familyKey: '',
        weight: 400,
        style: 'normal',
        sizePx,
        metricsBySize: new Map(),
      };
      // 不 push 到 this._faces、不改 this._defaultFace / this.face
      const m = this._ensureFaceSize(tempRec, sizePx);
      // 临时解析覆写了 wasm 全局 face 状态：清空共享加载标记，后续对已注册 face 的查询会自动重解析
      this._shared.loaded = false;
      this._shared.faceId = null;
      this._shared.sizePx = null;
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
    const { faceRec, sizePx } = this._resolveFace(faceOrSpec);
    const metrics = this._ensureFaceSize(faceRec, sizePx);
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
        || (typeof faceOrCodePoint === 'string' && Array.from(faceOrCodePoint).length === 1);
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
    const { faceRec, sizePx } = this._resolveFace(faceTarget);
    this._ensureFaceSize(faceRec, sizePx);
    return this.exports.fs_advance_of(cp >>> 0);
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
    const { faceRec, sizePx } = this._resolveFace(faceTarget);
    this._ensureFaceSize(faceRec, sizePx);

    const cps = [];
    if (typeof cpsIterable === 'string') {
      for (const ch of cpsIterable) {
        const cp = ch.codePointAt(0);
        cps.push(cp);
      }
    } else if (cpsIterable != null && typeof cpsIterable[Symbol.iterator] === 'function') {
      for (const item of cpsIterable) {
        const cp = normalizeCodePoint(item);
        if (cp < 0) throw new FontShaperError(`invalid codePoint ${String(item)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
        cps.push(cp);
      }
    } else {
      throw new FontShaperError('getAdvances requires an iterable or string of code points', FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    }

    const count = cps.length;
    const byteCount = count * 4;
    this.exports.fs_input_ensure_capacity(byteCount >>> 0);
    const ptr = this.exports.fs_input_ptr() >>> 0;
    if (byteCount > 0) {
      const dv = new DataView(this.memory.buffer, ptr, byteCount);
      for (let i = 0; i < count; i += 1) dv.setUint32(i * 4, cps[i] >>> 0, true);
    }
    this._shared.inputOwner = 'cps';
    this._shared.loaded = false;

    const writtenRaw = this.exports.fs_fill_advances(count >>> 0) >>> 0;
    const written = Math.min(writtenRaw, count);
    const outPtr = this.exports.fs_output_ptr() >>> 0;
    const result = out instanceof Float32Array ? out : new Float32Array(count);
    if (result.length < written) {
      throw new FontShaperError(`output Float32Array length ${result.length} < ${written}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
    }
    if (written > 0) {
      result.set(new Float32Array(this.memory.buffer, outPtr, written), 0);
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
    const { faceRec, sizePx } = this._resolveFace(faceTarget);
    this._ensureFaceSize(faceRec, sizePx);
    return this.exports.fs_kern_of(left >>> 0, right >>> 0);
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
    const { faceRec, sizePx } = this._resolveFace(faceTarget);
    this._ensureFaceSize(faceRec, sizePx);

    const cps = [];
    for (const item of input) {
      const cp = normalizeCodePoint(item);
      if (cp < 0) throw new FontShaperError(`invalid codePoint ${String(item)}`, FONT_SHAPER_ERROR.INVALID_CODE_POINT);
      cps.push(cp);
    }
    const fn = this.exports.fs_check_shaping;
    if (typeof fn !== 'function') return { code: 0, ok: true, reason: 'ok' };

    const byteCount = cps.length * 4;
    this.exports.fs_input_ensure_capacity(byteCount >>> 0);
    const ptr = this.exports.fs_input_ptr() >>> 0;
    if (byteCount > 0) {
      const dv = new DataView(this.memory.buffer, ptr, byteCount);
      for (let i = 0; i < cps.length; i += 1) dv.setUint32(i * 4, cps[i] >>> 0, true);
    }
    this._shared.inputOwner = 'cps';
    this._shared.loaded = false;
    const code = fn.call(this.exports, cps.length >>> 0);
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
    const defaultFallbacks = defaults.fallbackFamilies !== undefined
      ? defaults.fallbackFamilies
      : (defaults.fallbacks !== undefined ? defaults.fallbacks : defaults.fallbackFamily);
    const resolveTarget = (face) => {
      if (face !== undefined && face !== null) {
        if (typeof face === 'object' && !face[FACE_REC]) {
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
        }
        return face;
      }
      if (defaultFamily !== undefined) {
        const target = { family: defaultFamily, sizePx: defaultSizePx !== undefined ? defaultSizePx : face && face.sizePx };
        if (defaultFallbacks !== undefined) target.fallbackFamilies = defaultFallbacks;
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
    return { family: rec.family, weight: rec.weight, style: rec.style, sizePx };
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
    const resolutionCache = new Map();

    const resolveRecords = resolveRecordsWithAuto;

    const verdictOf = (rec, face, cp) => {
      const descriptor = shaper._faceDescriptorFor(rec, face);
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
      if (cp < 0) {
        const records = resolveRecords(face);
        const head = records[0] || null;
        return { codePoint: cpInput, face: head ? head.handle : null, fontId: head ? faceFontId(head) : null, covered: false, faceRec: head };
      }
      const records = resolveRecords(face);
      const cacheKey = `${cp}|${records.map((rec) => rec.id).join(',')}`;
      const cached = resolutionCache.get(cacheKey);
      if (cached) return cached;
      let picked = null;
      let covered = false;
      for (const rec of records) {
        const verdict = verdictOf(rec, face, cp);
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
      resolutionCache.set(cacheKey, result);
      if (resolutionCache.size > 4096) resolutionCache.clear();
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
        return shaper.getAdvance(shaper._faceDescriptorFor(resolution.faceRec, face), cp);
      },
      getAdvanceForCodePoint(face, codePoint) {
        const cp = normalizeCodePoint(codePoint);
        if (cp < 0) return { codePoint, advance: 0, face: null, fontId: null, covered: false };
        const resolution = resolveFor(face, cp);
        if (mustCover && resolution.faceRec && !resolution.covered) {
          throw new FontShaperError(`no face in the fallback chain covers code point U+${cp.toString(16).toUpperCase()}`, FONT_SHAPER_ERROR.FACE_NOT_FOUND);
        }
        const advance = resolution.faceRec
          ? shaper.getAdvance(shaper._faceDescriptorFor(resolution.faceRec, face), cp)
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
        return resolveRecords(face).map((rec) => ({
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
        const k = shaper.getKern(shaper._faceDescriptorFor(leftRes.faceRec, face), left, right);
        return Number.isFinite(k) ? k : 0;
      },
      getMetrics(face) {
        const records = resolveRecords(face);
        const head = records[0] || null;
        if (!head) {
          throw new FontShaperError('no face registered for the fallback chain; call openFace(fontBytes, { family }) first', FONT_SHAPER_ERROR.FACE_NOT_FOUND);
        }
        return shaper.getMetrics(shaper._faceDescriptorFor(head, face));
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
    }
    this._faces.length = 0;
    this._defaultFace = null;
    this.face = null;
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
