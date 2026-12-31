// audit 微信 canonical 字体整形桥（纯 JS，零宿主专属导入，Node/微信双运行）。
//
// 证据层级声明：L1-static-host-shim——Node 单测注入真实 committed unified
// audit_core.wasm 的已校验导出表（统一核心 ABI v5，路径由 core-loader.mjs
// CORE_WASM_RELATIVE_PATH 钉住、导出面由 CORE_FUNCTION_EXPORTS_V5 /
// CORE_REQUIRED_EXPORTS_V5 钉住），只证明契约自洽；
// 微信开发者工具模拟器（L3）与真机 JSVM（L4）结论不在本模块口径内
// （docs/07 §8.2 分层铁律）。
//
// 设计红线：
// - 字体管线唯一（ARCHITECTURE-NO-COMPROMISE §3.5 / Phase E）：微信侧与 Web 共用
//   同一份 canonical fs_* 适配器 air-font/font-core-adapter.mjs、canonical JS 封装
//   air-font/font-shaper.mjs；唯一来源是统一持久核心
//   audit_core.wasm 的 `audit-core` family profile（fs_* 子集；唯一 ABI v5 导出面，
//   由核心自身 air_core_abi_version() 探针选择）。
//   核心由调用方（wx-air-boot）单次加载并以 options.coreExports 预注入；本模块
//   不自行实例化 wasm、不保留 loader 双轨，缺 coreExports 或导出契约不符一律以
//   WxAirFontError / WxWasmLoaderError fail-closed，绝不回退到第二套字体封装、
//   绝不伪造度量。
// - 默认包路径常量 'audit-wasm/audit_core.wasm'（与 wx-entry
//   WX_ENTRY_AUDIT_CORE_WASM_PATHS / engine-entry BOOT_PREWARM_WASM_PATHS 一致）
//   仅作对外常量，不在本模块加载。
// - 度量只来自已打开 face 的真实整形结果：provider 由 canonical
//   createFontMetricsProvider(shaper, defaults) 构造，调用方必须先经
//   options.faces / options.fontBytes 注册 face 字节（shaper.openFace）；
//   未注册 family 与无 face 查询均按 canonical 语义抛错，不做尺寸猜测回退。
// - options.coreExports 与 packagePath/bytes/wasmBytes 互斥（核心已预注入）；
//   调用方透传的宿主/字节源选项（wx/host/loader 透传键等）在本模块不再生效。

import {
  AirFontShaper,
  createFontMetricsProvider,
  createFontShaper,
} from '../../air-font/font-shaper.mjs';
import { createFontCoreAdapter } from '../../air-font/font-core-adapter.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from './wx-entry.mjs';
import {
  validateWasmExports,
  verifyCoreWasmAbi,
} from './wx-wasm-loader.mjs';

export const WX_AIR_FONT_SCHEMA_VERSION = 'audit-wx-air-font/1';
export const WX_AIR_FONT_EVIDENCE_LAYER = 'L1-static-host-shim';
// The font namespace comes only from the unified
// persistent core (`audit_core.wasm`, `audit-core` family profile: the single
// ABI v5 export surface, live-pinned by the wx-wasm-loader `AUDIT_CORE_*`
// constants — no fixed export count is hardcoded here),
// preloaded and passed in by the caller as `options.coreExports`.
export const WX_AIR_FONT_CORE_PROFILE = 'audit-core';
export const WX_AIR_FONT_CORE_PACKAGE_PATH = WX_ENTRY_AUDIT_CORE_WASM_PATHS.core;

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

// 经调用方预注入的统一持久核心 audit_core.wasm（profile「audit-core」）导出表，
// 用 canonical createFontShaper({ adapter }) 包裹成真实 AirFontShaper，并按需
// 以 options.faces / options.fontBytes 预注册 face（shaper.openFace），最后用
// canonical createFontMetricsProvider(shaper, defaults) 构造度量 provider。
// coreExports 必经 validateWasmExports(audit-core) 与 verifyCoreWasmAbi 严格校验；
// 本模块不调用任何 wasm loader，缺 coreExports 直接 fail-closed。
// 成功返回 { shaper, fontMetricsProvider, wasmExports, profile, exportCount, openedFaces }。
// 失败一律抛出结构化错误：导出/ABI 问题为 WxWasmLoaderError，
// 本模块选项/face/shaper/provider 问题为 WxAirFontError；绝不回退伪造成功。
export async function createWxFontShaper(options = {}) {
  const opts = assertPlainOptions(options, 'createWxFontShaper');

  if (opts.profile !== undefined && opts.profile !== WX_AIR_FONT_CORE_PROFILE) {
    throw optionError(`options.profile must be ${JSON.stringify(WX_AIR_FONT_CORE_PROFILE)}, got ${describeValue(opts.profile)}`);
  }

  let fontShaperOptions = {};
  if (opts.fontShaperOptions !== undefined) {
    if (!isPlainObject(opts.fontShaperOptions)) {
      throw optionError(`options.fontShaperOptions must be a plain object, got ${describeValue(opts.fontShaperOptions)}`);
    }
    for (const key of FONT_SHAPER_OPTION_CONFLICT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(opts.fontShaperOptions, key)) {
        throw optionError(`options.fontShaperOptions must not set ${JSON.stringify(key)}; wasm exports are always injected from the preloaded core exports`);
      }
    }
    fontShaperOptions = opts.fontShaperOptions;
  }

  const { descriptors, faceOptions } = normalizeFaceDescriptors(opts);
  const defaults = buildWxFontMetricsDefaults(opts);

  if (opts.coreExports === undefined || opts.coreExports === null) {
    throw optionError('options.coreExports (validated unified core exports) is required; createWxFontShaper consumes only preloaded core exports and does not load wasm');
  }
  if (opts.packagePath !== undefined || opts.bytes !== undefined || opts.wasmBytes !== undefined) {
    throw optionError('options.coreExports cannot be combined with packagePath/bytes/wasmBytes');
  }

  const wasmExports = validateWasmExports(opts.coreExports, { profile: WX_AIR_FONT_CORE_PROFILE });
  verifyCoreWasmAbi(wasmExports, 'wx-air-font-core');

  let shaper;
  // The canonical font-core adapter consumes the full validated core exports
  // table directly: it re-probes air_core_abi_version / air_core_capabilities
  // itself (ABI 5 known mask 0x7ffffffe, font namespace
  // bit 0x10) and reads the fs_* namespace + shared memory from the same
  // exports table.
  try {
    const adapter = createFontCoreAdapter({ fontExports: wasmExports });
    shaper = createFontShaper({ ...fontShaperOptions, adapter });
  } catch (e) {
    throw new WxAirFontError(
      `createWxFontShaper: failed to wrap wasm exports with the canonical font shaper: ${errorMessage(e)}`,
      WX_AIR_FONT_ERROR_CODES.SHAPER_INVALID,
      { phase: 'shaper-wrap', cause: e },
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
      { phase: 'shaper-wrap' },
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

  return {
    shaper,
    fontMetricsProvider,
    wasmExports,
    profile: WX_AIR_FONT_CORE_PROFILE,
    exportCount: Object.keys(wasmExports).length,
    openedFaces,
  };
}
