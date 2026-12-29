// audit 微信 canonical 字体整形桥（纯 JS，零宿主专属导入，Node/微信双运行）。
//
// 证据层级声明：L1-static-host-shim——Node 单测以 mock WXWebAssembly 桥接真实
// instantiateWxWasm 代码路径，只证明契约自洽；微信开发者工具模拟器（L3）与真机
// JSVM（L4）结论不在本模块口径内（docs/07 §8.2 分层铁律）。
//
// 设计红线：
// - 字体管线唯一（ARCHITECTURE-NO-COMPROMISE §3.5 / Phase E）：微信侧与 Web 共用
//   同一份 canonical fs_* 适配器 air-font/font-core-adapter.mjs、canonical JS 封装
//   air-font/font-shaper.mjs 与同一份 audit_font_shaper.wasm（18 exports profile
//   「audit-font-shaper」），经 wx-wasm-loader.instantiateWxWasm 加载并校验导出 ABI；
//   缺导出一律以 WxWasmLoaderError fail-closed，绝不回退到第二套字体封装、绝不伪造度量。
// - 默认包路径与 wx-engine-boot 的 BOOT_PREWARM_WASM_PATHS.font 一致
//   （'audit_font_shaper.wasm'，包根相对路径，经 cleanPackageWasmPath 守卫）。
// - 度量只来自已打开 face 的真实整形结果：provider 由 canonical
//   createFontMetricsProvider(shaper, defaults) 构造，调用方必须先经
//   options.faces / options.fontBytes 注册 face 字节（shaper.openFace）；
//   未注册 family 与无 face 查询均按 canonical 语义抛错，不做尺寸猜测回退。
// - 宿主注入面：options.wx（读取 wx.WXWebAssembly 或 wx.WebAssembly）/
//   options.host / options.wxWebAssembly、loader 透传项（byteHost/mode/imports/
//   bytes/readBytes/fetch/allowByteFallback/hostKind）与测试注入面
//   options.instantiateWxWasmFn；模块顶层不假设任何宿主全局存在。

import {
  AirFontShaper,
  createFontMetricsProvider,
  createFontShaper,
} from '../../air-font/font-shaper.mjs';
import { createFontCoreAdapter } from '../../air-font/font-core-adapter.mjs';
import {
  WASM_EXPORT_PROFILES,
  cleanPackageWasmPath,
  instantiateWxWasm,
  validateWasmExports,
} from './wx-wasm-loader.mjs';

export const WX_AIR_FONT_SCHEMA_VERSION = 'audit-wx-air-font/1';
export const WX_AIR_FONT_EVIDENCE_LAYER = 'L1-static-host-shim';
export const WX_AIR_FONT_PROFILE = 'audit-font-shaper';
export const WX_AIR_FONT_PACKAGE_PATH = 'audit_font_shaper.wasm';

export const WX_AIR_FONT_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_AIR_FONT_INVALID_OPTIONS',
  INVALID_FACES: 'WX_AIR_FONT_INVALID_FACES',
  FACE_OPEN_FAILED: 'WX_AIR_FONT_FACE_OPEN_FAILED',
  SHAPER_INVALID: 'WX_AIR_FONT_SHAPER_INVALID',
  PROVIDER_INVALID: 'WX_AIR_FONT_PROVIDER_INVALID',
});

export class WxAirFontError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'WxAirFontError';
    this.code = code || 'WX_AIR_FONT_ERROR';
    this.errCode = this.code;
    if (details && typeof details === 'object') {
      for (const key of ['phase', 'path', 'family', 'cause', 'missing']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

const HOST_KINDS = Object.freeze(['wxwebassembly', 'webassembly', 'injected']);
const LOADER_PASSTHROUGH_KEYS = Object.freeze([
  'byteHost',
  'mode',
  'imports',
  'readBytes',
  'fetch',
  'allowByteFallback',
  'expectedExports',
]);
const FONT_SHAPER_OPTION_CONFLICT_KEYS = Object.freeze([
  'adapter',
  'exports',
  'instance',
  'shaperSource',
  'wasmBytes',
  'WebAssemblyModule',
  'WebAssembly',
  'instantiate',
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

function isByteSource(v) {
  return v instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(v);
}

function describeValue(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
  if (typeof v !== 'object') return `${typeof v}(${String(v)})`;
  return Object.prototype.toString.call(v);
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

function optionError(message) {
  return new WxAirFontError(`createWxFontShaper: ${message}`, WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS, { phase: 'options' });
}

function facesError(message) {
  return new WxAirFontError(`createWxFontShaper: ${message}`, WX_AIR_FONT_ERROR_CODES.INVALID_FACES, { phase: 'faces' });
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function assertPlainOptions(options, callerLabel) {
  if (options === undefined) return {};
  if (!isPlainObject(options)) {
    throw new WxAirFontError(`${callerLabel}: options must be a plain object`, WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS, { phase: 'options' });
  }
  return options;
}

// 纯函数：把调用方 defaults（options.defaults，顶层 family/sizePx 等仅作回退来源）
// 归一成 canonical createFontMetricsProvider 的 defaults 形状
// （{ family, sizePx, fallbackFamilies|fallbacks|fallbackFamily, variations }）。
// 只做形状与基本值域校验，fallback 链细则由 canonical 封装在构造 provider 时裁决。
export function buildWxFontMetricsDefaults(options = {}) {
  const opts = assertPlainOptions(options, 'buildWxFontMetricsDefaults');
  let fromDefaults = {};
  if (opts.defaults !== undefined) {
    if (!isPlainObject(opts.defaults)) {
      throw new WxAirFontError('buildWxFontMetricsDefaults: options.defaults must be a plain object', WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS, { phase: 'options' });
    }
    fromDefaults = opts.defaults;
  }
  const pick = (obj) => {
    const out = {};
    const family = firstDefined(obj.family, obj.fontFamily);
    if (family !== undefined) out.family = family;
    const sizePx = firstDefined(obj.sizePx, obj.fontSizePx);
    if (sizePx !== undefined) out.sizePx = sizePx;
    for (const key of ['fallbackFamilies', 'fallbacks', 'fallbackFamily', 'variations']) {
      if (obj[key] !== undefined) out[key] = obj[key];
    }
    return out;
  };
  const merged = { ...pick(opts), ...pick(fromDefaults) };
  if (merged.family !== undefined
    && (typeof merged.family !== 'string' || merged.family.trim().length === 0)) {
    throw new WxAirFontError(
      `buildWxFontMetricsDefaults: defaults.family must be a non-empty string, got ${describeValue(merged.family)}`,
      WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS,
      { phase: 'options' },
    );
  }
  if (merged.sizePx !== undefined
    && (typeof merged.sizePx !== 'number' || !Number.isFinite(merged.sizePx) || merged.sizePx <= 0)) {
    throw new WxAirFontError(
      `buildWxFontMetricsDefaults: defaults.sizePx must be a positive finite number, got ${describeValue(merged.sizePx)}`,
      WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS,
      { phase: 'options' },
    );
  }
  return merged;
}

function resolveExplicitHost(options) {
  let hostKind = options.hostKind;
  if (hostKind !== undefined && (typeof hostKind !== 'string' || !HOST_KINDS.includes(hostKind))) {
    throw optionError(`options.hostKind must be one of ${HOST_KINDS.join(', ')}, got ${describeValue(hostKind)}`);
  }
  let host;
  if (options.host !== undefined) {
    host = options.host;
  } else if (options.wxWebAssembly !== undefined) {
    host = options.wxWebAssembly;
  } else if (options.WXWebAssembly !== undefined) {
    host = options.WXWebAssembly;
  } else if (options.wx !== undefined) {
    const wx = options.wx;
    if (wx === null || (typeof wx !== 'object' && typeof wx !== 'function')) {
      throw optionError(`options.wx must be an object exposing WXWebAssembly.instantiate(), got ${describeValue(wx)}`);
    }
    if (wx.WXWebAssembly !== undefined) host = wx.WXWebAssembly;
    else if (wx.WebAssembly !== undefined) host = wx.WebAssembly;
    // wx 对象上没有 wasm 宿主时不注入 host：交由 loader 按全局
    // WXWebAssembly/WebAssembly 适配（或显式字节源走 bytes 主模式）。
  }
  if (host !== undefined) {
    if (!host || (typeof host !== 'object' && typeof host !== 'function') || typeof host.instantiate !== 'function') {
      throw optionError('wasm host must expose instantiate() (options.host / options.wxWebAssembly / options.wx.WXWebAssembly)');
    }
    return { host, hostKind };
  }
  if (hostKind !== undefined) {
    throw optionError('options.hostKind requires an explicit wasm host (options.host, options.wxWebAssembly, or options.wx.WXWebAssembly)');
  }
  return null;
}

function toFaceBytes(value, label) {
  let bytes = null;
  if (value instanceof Uint8Array) {
    bytes = new Uint8Array(value);
  } else if (value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
    bytes = new Uint8Array(value.slice(0));
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (!bytes) {
    throw facesError(`${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView, got ${describeValue(value)}`);
  }
  if (bytes.byteLength === 0) {
    throw facesError(`${label} must not be empty`);
  }
  return bytes;
}

function descriptorBytesValue(desc) {
  return firstDefined(desc.bytes, desc.fontBytes, desc.data);
}

function validateDescriptorFamily(family, label) {
  if (family === undefined) return undefined;
  if (typeof family !== 'string' || family.trim().length === 0) {
    throw facesError(`${label} family must be a non-empty string, got ${describeValue(family)}`);
  }
  return family;
}

function normalizeFaceDescriptor(rawDesc, label) {
  if (!isPlainObject(rawDesc)) {
    throw facesError(`${label} must be a plain object descriptor exposing bytes, got ${describeValue(rawDesc)}`);
  }
  const bytesValue = descriptorBytesValue(rawDesc);
  if (bytesValue === undefined) {
    throw facesError(`${label} must expose face bytes via bytes/fontBytes/data`);
  }
  return {
    family: validateDescriptorFamily(
      firstDefined(rawDesc.family, rawDesc.fontFamily),
      label,
    ),
    bytes: toFaceBytes(bytesValue, `${label} bytes`),
    faceIndex: rawDesc.faceIndex,
    fontSizePx: rawDesc.fontSizePx,
    sizePx: rawDesc.sizePx,
    weight: rawDesc.weight,
    style: firstDefined(rawDesc.style, rawDesc.fontStyle),
    variations: rawDesc.variations,
  };
}

// 把 options.faces（{family: bytes|descriptor} / Map / descriptor 数组）与单 face
// 便捷面 options.fontBytes 一次性归一成 descriptor 列表；只校验形状与字节非空，
// 真正的字体解析错误在 openFace 时以 FACE_OPEN_FAILED 报告。
function normalizeFaceDescriptors(options) {
  const descriptors = [];

  if (options.faces !== undefined && options.faces !== null) {
    const faces = options.faces;
    if (faces instanceof Map) {
      for (const [family, value] of faces) {
        const label = `options.faces entry ${describeValue(family)}`;
        const validFamily = validateDescriptorFamily(family, label);
        if (isByteSource(value)) {
          descriptors.push(normalizeFaceDescriptor({ family: validFamily, bytes: value }, label));
        } else if (isPlainObject(value)) {
          descriptors.push(normalizeFaceDescriptor({ family: validFamily, ...value }, label));
        } else {
          throw facesError(`${label} must be byte source or a plain object descriptor, got ${describeValue(value)}`);
        }
      }
    } else if (Array.isArray(faces)) {
      faces.forEach((item, index) => {
        descriptors.push(normalizeFaceDescriptor(item, `options.faces[${index}]`));
      });
    } else if (isPlainObject(faces)) {
      for (const [family, value] of Object.entries(faces)) {
        const label = `options.faces entry ${JSON.stringify(family)}`;
        const validFamily = validateDescriptorFamily(family, label);
        if (isByteSource(value)) {
          descriptors.push(normalizeFaceDescriptor({ family: validFamily, bytes: value }, label));
        } else if (isPlainObject(value)) {
          descriptors.push(normalizeFaceDescriptor({ family: validFamily, ...value }, label));
        } else {
          throw facesError(`${label} must be byte source or a plain object descriptor, got ${describeValue(value)}`);
        }
      }
    } else {
      throw facesError(`options.faces must be a plain object map, a Map, or an array of descriptors, got ${describeValue(faces)}`);
    }
  }

  if (options.fontBytes !== undefined) {
    descriptors.push(normalizeFaceDescriptor({
      family: firstDefined(options.family, options.fontFamily),
      bytes: options.fontBytes,
      faceIndex: options.faceIndex,
      fontSizePx: firstDefined(options.fontSizePx, options.sizePx),
      weight: options.weight,
      style: firstDefined(options.style, options.fontStyle),
      variations: options.variations,
    }, 'options.fontBytes'));
  }

  let faceOptions = {};
  if (options.faceOptions !== undefined) {
    if (!isPlainObject(options.faceOptions)) {
      throw optionError(`options.faceOptions must be a plain object, got ${describeValue(options.faceOptions)}`);
    }
    faceOptions = options.faceOptions;
  }

  return { descriptors, faceOptions };
}

function resolveOpenFaceOptions(desc, faceOptions) {
  const opts = {};
  if (desc.family !== undefined) opts.family = desc.family;
  const faceIndex = firstDefined(desc.faceIndex, faceOptions.faceIndex);
  if (faceIndex !== undefined) opts.faceIndex = faceIndex;
  const fontSizePx = firstDefined(desc.fontSizePx, desc.sizePx, faceOptions.fontSizePx, faceOptions.sizePx);
  if (fontSizePx !== undefined) opts.fontSizePx = fontSizePx;
  const weight = firstDefined(desc.weight, faceOptions.weight);
  if (weight !== undefined) opts.weight = weight;
  const style = firstDefined(desc.style, faceOptions.style, faceOptions.fontStyle);
  if (style !== undefined) opts.style = style;
  const variations = firstDefined(desc.variations, faceOptions.variations);
  if (variations !== undefined) opts.variations = variations;
  return opts;
}

function extractWasmExports(rawResult) {
  const invalid = (why) => new WxAirFontError(
    `createWxFontShaper: wasm load result exposes no usable exports (${why})`,
    WX_AIR_FONT_ERROR_CODES.SHAPER_INVALID,
    { phase: 'exports' },
  );
  if (!rawResult || (typeof rawResult !== 'object' && typeof rawResult !== 'function') || Array.isArray(rawResult)) {
    throw invalid(`expected an instantiate result object, got ${describeValue(rawResult)}`);
  }
  let exportsObj = null;
  let instance = null;
  if (rawResult.instance && typeof rawResult.instance === 'object' && !Array.isArray(rawResult.instance)
    && rawResult.instance.exports && typeof rawResult.instance.exports === 'object' && !Array.isArray(rawResult.instance.exports)) {
    instance = rawResult.instance;
    exportsObj = rawResult.instance.exports;
  } else if (rawResult.exports && typeof rawResult.exports === 'object' && !Array.isArray(rawResult.exports)) {
    exportsObj = rawResult.exports;
    instance = rawResult.instance && typeof rawResult.instance === 'object' ? rawResult.instance : null;
  } else if (typeof rawResult.fs_parse_face === 'function' || rawResult.memory !== undefined) {
    exportsObj = rawResult;
  }
  if (!exportsObj) throw invalid('no exports object on the result, its instance, or the result itself');
  return { exportsObj, instance };
}

// 经 wx-wasm-loader 加载 audit_font_shaper.wasm（profile「audit-font-shaper」），
// 用 canonical createFontShaper({ exports }) 包裹成真实 AirFontShaper，并按需
// 以 options.faces / options.fontBytes 预注册 face（shaper.openFace），最后用
// canonical createFontMetricsProvider(shaper, defaults) 构造度量 provider。
// 成功返回 { shaper, fontMetricsProvider, wasmExports, profile, path, mode,
// hostKind, hostSource, usedByteFallback, exportCount, openedFaces }。
// 失败一律抛出结构化错误：路径/宿主/导出 ABI 问题为 WxWasmLoaderError，
// 本模块选项/face/shaper/provider 问题为 WxAirFontError；绝不回退伪造成功。
export async function createWxFontShaper(options = {}) {
  const opts = assertPlainOptions(options, 'createWxFontShaper');

  if (opts.profile !== undefined && opts.profile !== WX_AIR_FONT_PROFILE) {
    throw optionError(`options.profile must be ${JSON.stringify(WX_AIR_FONT_PROFILE)} (the single canonical font shaper profile), got ${describeValue(opts.profile)}`);
  }

  let fontShaperOptions = {};
  if (opts.fontShaperOptions !== undefined) {
    if (!isPlainObject(opts.fontShaperOptions)) {
      throw optionError(`options.fontShaperOptions must be a plain object, got ${describeValue(opts.fontShaperOptions)}`);
    }
    for (const key of FONT_SHAPER_OPTION_CONFLICT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(opts.fontShaperOptions, key)) {
        throw optionError(`options.fontShaperOptions must not set ${JSON.stringify(key)}; wasm exports are always injected from the wx loader result`);
      }
    }
    fontShaperOptions = opts.fontShaperOptions;
  }

  const rawPath = opts.packagePath !== undefined ? opts.packagePath : WX_AIR_FONT_PACKAGE_PATH;
  const cleanPath = cleanPackageWasmPath(rawPath);

  const instantiateFn = opts.instantiateWxWasmFn !== undefined ? opts.instantiateWxWasmFn : instantiateWxWasm;
  if (typeof instantiateFn !== 'function') {
    throw optionError(`options.instantiateWxWasmFn must be a function, got ${describeValue(opts.instantiateWxWasmFn)}`);
  }

  const resolvedHost = resolveExplicitHost(opts);
  const { descriptors, faceOptions } = normalizeFaceDescriptors(opts);
  const defaults = buildWxFontMetricsDefaults(opts);

  const loaderOptions = { profile: WX_AIR_FONT_PROFILE };
  if (resolvedHost) {
    loaderOptions.host = resolvedHost.host;
    if (resolvedHost.hostKind !== undefined) loaderOptions.hostKind = resolvedHost.hostKind;
  }
  for (const key of LOADER_PASSTHROUGH_KEYS) {
    if (opts[key] !== undefined) loaderOptions[key] = opts[key];
  }
  const wasmBytes = firstDefined(opts.bytes, opts.wasmBytes);
  if (wasmBytes !== undefined) loaderOptions.bytes = wasmBytes;

  const rawResult = await instantiateFn(cleanPath, loaderOptions);

  const { exportsObj } = extractWasmExports(rawResult);
  const wasmExports = validateWasmExports(exportsObj, { profile: WX_AIR_FONT_PROFILE });

  let shaper;
  try {
    const adapter = createFontCoreAdapter({ fontExports: wasmExports });
    shaper = createFontShaper({ ...fontShaperOptions, adapter });
  } catch (e) {
    throw new WxAirFontError(
      `createWxFontShaper: failed to wrap wasm exports with the canonical font shaper: ${errorMessage(e)}`,
      WX_AIR_FONT_ERROR_CODES.SHAPER_INVALID,
      { phase: 'shaper-wrap', path: cleanPath, cause: e },
    );
  }
  if (!(shaper instanceof AirFontShaper)
    || typeof shaper.openFace !== 'function'
    || typeof shaper.getAdvance !== 'function'
    || typeof shaper.getKern !== 'function'
    || typeof shaper.getMetrics !== 'function') {
    throw new WxAirFontError(
      'createWxFontShaper: canonical wrapper did not produce a genuine AirFontShaper instance',
      WX_AIR_FONT_ERROR_CODES.SHAPER_INVALID,
      { phase: 'shaper-wrap', path: cleanPath },
    );
  }

  const openedFaces = [];
  for (const desc of descriptors) {
    const openOpts = resolveOpenFaceOptions(desc, faceOptions);
    let handle;
    try {
      handle = shaper.openFace(desc.bytes, openOpts);
    } catch (e) {
      try { shaper.dispose(); } catch { /* 清理失败不得掩盖原始 face 错误 */ }
      throw new WxAirFontError(
        `createWxFontShaper: openFace failed for family ${JSON.stringify(desc.family)}: ${errorMessage(e)}`,
        WX_AIR_FONT_ERROR_CODES.FACE_OPEN_FAILED,
        { phase: 'face-open', family: desc.family, cause: e },
      );
    }
    openedFaces.push({
      family: handle.family,
      faceIndex: handle.faceIndex,
      sizePx: handle.sizePx,
      weight: handle.weight,
      style: handle.style,
      unitsPerEm: handle.unitsPerEm,
      fontHash: handle.fontHash,
    });
  }

  let fontMetricsProvider;
  try {
    fontMetricsProvider = createFontMetricsProvider(shaper, defaults);
  } catch (e) {
    throw new WxAirFontError(
      `createWxFontShaper: failed to build font metrics provider: ${errorMessage(e)}`,
      WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS,
      { phase: 'provider', cause: e },
    );
  }
  if (!fontMetricsProvider || typeof fontMetricsProvider !== 'object'
    || typeof fontMetricsProvider.getAdvance !== 'function'
    || typeof fontMetricsProvider.getKern !== 'function'
    || typeof fontMetricsProvider.getMetrics !== 'function') {
    throw new WxAirFontError(
      'createWxFontShaper: font metrics provider must expose getAdvance/getKern/getMetrics functions',
      WX_AIR_FONT_ERROR_CODES.PROVIDER_INVALID,
      { phase: 'provider' },
    );
  }

  const rawObj = rawResult && typeof rawResult === 'object' ? rawResult : {};
  return {
    shaper,
    fontMetricsProvider,
    wasmExports,
    profile: WASM_EXPORT_PROFILES[WX_AIR_FONT_PROFILE].profile,
    path: typeof rawObj.path === 'string' ? rawObj.path : cleanPath,
    mode: typeof rawObj.mode === 'string' ? rawObj.mode : null,
    hostKind: typeof rawObj.hostKind === 'string' ? rawObj.hostKind : null,
    hostSource: typeof rawObj.hostSource === 'string' ? rawObj.hostSource : null,
    usedByteFallback: rawObj.usedByteFallback === true,
    exportCount: Object.keys(wasmExports).length,
    openedFaces,
  };
}

// 便捷面：直接返回 canonical 度量 provider（{ getAdvance, getKern, getMetrics }），
// 并把底层 AirFontShaper 以 .shaper 引用挂到 provider 上（不改 provider 方法）。
export async function createWxFontMetricsProvider(options = {}) {
  const { shaper, fontMetricsProvider } = await createWxFontShaper(options);
  try {
    fontMetricsProvider.shaper = shaper;
  } catch {
    /* provider 只读时保留标准三方法接口，.shaper 仅是便捷引用 */
  }
  return fontMetricsProvider;
}
