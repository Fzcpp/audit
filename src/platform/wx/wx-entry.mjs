// audit wx-entry（Phase E：与 Web 共用同一 AIR1 单文档树栈的 wx 运行时入口）。
//
// 本模块是纯 JS 运行时源码（零 node: 导入、零动态代码求值、不依赖 TextEncoder/
// TextDecoder、无 import.meta），可被主包启动器 / 共享引擎 bundle / 分包工厂共享。
//
// 职责：
// 1) bootToken 代次守卫（docs/07 §3.3）：每次 start 新建 token，stop 后后续异步
//    回调一律丢弃、并 dispose 当前 AIR1 controller；bootGame 在 token 已停止时
//    fail-closed（dispose 刚建好的 controller 并拒绝）。
// 2) 分包加载：wx.loadSubpackage 成功回调后才读分包内资产（docs/07 §1：
//    loadSubpackage 下载完自动执行代码；preDownload 只下载）。
// 3) AIR1 数据解码（只读、纯数据）：openAir1Container 解析 28B 头 + 20B 目录项，
//    字符串池按 SEC_STRINGS(0x0002) 头部（stringCount/unitCount/offsets/u16 码元）
//    直接解码；不依赖任何旧模板加载/池包装运行时。
// 4) AIR1 启动路径 bootGame(subpackageName, options)：读取分包烘焙的 UTF-8
//    HTML 模板（默认 template.html；与 Web 同一构建产物文档格式）、Phase F
//    预烘焙规则表（默认 rules.apr1，缺产物 fail-closed；CSS 文本编译回退已移除）
//    与 @keyframes 旁路（默认 keyframes.json，避免切换后静默丢动画），以及
//    预烘焙 FontAsset（默认 font.faf1，FAF1 v2，缺产物/损坏/旧版本 fail-closed；
//    legacy .ttf 字体源与旧版双 wasm 路径已移除），经注入的 createWxAirBoot
//    （M1480：VirtualDocument + AirHostPlatform + canonical FontShaper wasm）
//    在**同一 VirtualDocument** 上启动真实运行时；与 Web 共用同一 AIR1 文档树
//    契约与布局栈。
//    M323：bootGame 选项采用严格白名单（WX_ENTRY_BOOT_OPTION_KEYS）——entry
//    自有键被消费后不透传，其余白名单键原样转发给 createWxAirBoot；任何
//    未知/已退役键在任何分包资产读取前以 WX_ENTRY_INVALID_OPTIONS 失败。
//    仅内核模式，无 JS 引擎回退路径：没有模式旋钮参数，未知键统一由严格白名单拒绝。
// 5) L3 探针 runL3Probe：AIR1 容器/池校验 + wasm/loadFont/canvas2d 桥接读取；
//    无包内资产（wasmUrl/fontPath 未显式给出）时对应项 skipped；读取/实例化/
//    宿主调用抛错一律以带 code 与 cause 的 WxEntryError fail-closed 抛出，
//    不吞错、不返回 error 兜底报告、不伪造成功（ADR-037）。
//
// 证据层级：L1-static-host-shim（纯 Node 可测）。未在 L3 模拟器/L4 真机实跑
// （docs/07 §8.2），结论不得外推为微信验收通过。

export const WX_ENTRY_SCHEMA_VERSION = 'audit-wx-entry/1';
export const WX_ENTRY_EVIDENCE_LAYER = 'L1-static-host-shim';

// Phase E canonical AIR1 wx package layout constants (shared with build-wx /
// engine-entry / package-gate tests; runtime never guesses paths):
// - `audit-engine/game.js` is the shared engine subpackage entry (auto-executed
//   by wx.loadSubpackage, attaches its export namespace to the documented
//   global slot `__AUDIT_WX_AIR_ENGINE__`);
// - `audit-wasm/` is the dedicated wasm subpackage (loaded by the launcher
//   before the engine boot prewarm; wasm never ships in the main package);
// - each game subpackage `games/<id>/template.html` holds the baked HTML
//   document for the single VirtualDocument tree.
export const WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE = 'audit-engine';
export const WX_ENTRY_AUDIT_WASM_SUBPACKAGE = 'audit-wasm';
export const WX_ENTRY_ENGINE_GLOBAL_KEY = '__AUDIT_WX_AIR_ENGINE__';
// The single unified persistent core
// (`audit-core` family profile: the only ABI v5 export surface, live-pinned by
// the wx-wasm-loader `AUDIT_CORE_*` constants and selected by
// the core's own air_core_abi_version() probe) is the only default wasm the wx
// package stages and loads. `audit-wasm/` carries the plain module plus its
// brotli twin; the loader prefers the plain path and falls back to `.wasm.br`
// fail-closed when the plain file is missing.
export const WX_ENTRY_AUDIT_CORE_WASM_PATHS = Object.freeze({
  core: 'audit-wasm/audit_core.wasm',
  coreBr: 'audit-wasm/audit_core.wasm.br',
});
export const WX_ENTRY_DEFAULT_CORE_WASM_PATH = WX_ENTRY_AUDIT_CORE_WASM_PATHS.core;
// M223/M323: the retired standalone layout/font shaper package paths and the
// explicit two-wasm options are gone; bootGame's strict option allowlist
// rejects them (and any other unknown key) fail-closed.
export const WX_ENTRY_DEFAULT_TEMPLATE_PATH = 'template.html';
export const WX_ENTRY_DEFAULT_RULES_PATH = 'rules.apr1';
export const WX_ENTRY_DEFAULT_KEYFRAMES_PATH = 'keyframes.json';
export const WX_ENTRY_DEFAULT_FONT_ASSET_PATH = 'font.faf1';
export const WX_ENTRY_KEYFRAMES_FORMAT = 'audit-wx-keyframes/1';
export const WX_ENTRY_DEFAULT_FONT_FAMILY = 'audit-wx-font';

// M323 strict bootGame option allowlist (final form): every accepted option key
// is declared below; any key outside WX_ENTRY_BOOT_OPTION_KEYS fails closed
// with WX_ENTRY_INVALID_OPTIONS before any package asset read. There are no
// per-legacy-name rejection lists: retired option names are simply absent.
// - BOOT_ENTRY_OPTION_KEYS: consumed by wx-entry and never forwarded verbatim
//   (`wx` is accepted because the generated subpackage factory passes it; the
//   entry always binds airOptions.wx to its own host object).
// - BOOT_FORWARD_OPTION_KEYS: copied verbatim into the createWxAirBoot options
//   (`airOptions`) so kernel-mode plumbing, keyframes/rules/fontAsset overrides
//   and the documented wx-air-boot option surface keep working; the air-boot
//   layer validates their values. `coreWasmModule` is forwarded so the engine
//   prewarm's compiled WebAssembly.Module can be shared across game boots
//   (each boot still instantiates a fresh core instance). Retired names
//   (cssTexts, strictFontAsset, fontMetricsProvider, metricsProvider, legacy
//   two-wasm paths, raw .ttf font source keys) and other test-only core/loader
//   injection plumbing are intentionally not part of the production bootGame
//   contract.
const BOOT_ENTRY_OPTION_KEYS = Object.freeze([
  'token',
  'createAirBoot',
  'templatePath',
  'precompiledRulesPath',
  'rulesPath',
  'keyframesPath',
  'fontAssetPath',
  'coreWasmPackagePath',
  'html',
  'fontFamily',
  'wx',
]);

const BOOT_FORWARD_OPTION_KEYS = Object.freeze([
  // Explicit package-asset overrides and @keyframes providers.
  'precompiledRules',
  'keyframes',
  'keyframesOf',
  'getKeyframes',
  'fontAsset',
  'fontAssets',
  'fontAssetFamily',
  // wx-air-boot host / document / viewport / input wiring.
  'screenCanvas',
  'canvas',
  'glAttributes',
  'now',
  'fetchImpl',
  'glyphCanvasFactory',
  'createDocumentShim',
  'registeredFamily',
  'fontRegistry',
  'userDataPath',
  'padding',
  'color',
  'metrics',
  'includeAlphaData',
  'reuseCanvas',
  'doc',
  'runGameScripts',
  'window',
  'viewport',
  'connectInput',
  // Font shaper defaults / face selection.
  'defaultFontSizePx',
  'fontSizePx',
  'fontDefaults',
  'defaultFontWeight',
  'defaultFontStyle',
  'faceIndex',
  'weight',
  'style',
  'fontFamilies',
  // wx-air-boot assembly forward keys.
  'baseUrl',
  'layoutOptions',
  'resolverOptions',
  'composite',
  'compositeOptions',
  'transitionRegistry',
  'transitions',
  'transitionStartMs',
  'transitionStyleOf',
  'getTransitionStyle',
  'animationStyleOf',
  'getAnimationStyle',
  'animationStartMs',
  'animationAutoPlay',
  'resourceMap',
  'images',
  'svg',
  'svgResources',
  'svgResourceOf',
  'getSvgResource',
  'svgRegistry',
  'decodeImage',
  'externalTextures',
  'maxTextureBytes',
  'rendererOptions',
  'env',
  'publishDiagnostics',
  'loadFont',
  'rasterizeGlyph',
  'rasterizeMissingGlyphs',
  'fetchBytes',
  'requestFrame',
  'cancelFrame',
  'scheduler',
  'packOptions',
  'bootPrewarmMs',
  // M274: engine-prewarm compiled WebAssembly.Module shared across game boots.
  'coreWasmModule',
  'atlas',
  'atlasOptions',
  'passThroughUnknownFamily',
  // wx-air-boot input bridge forward keys.
  'clickThresholdPx',
  'clickIntervalMs',
  'compatMouse',
  'viewportToDocument',
  'getStyleOf',
  'getSideTables',
  'sideTables',
  'boxExtrasOf',
  'getBoxExtras',
  'defaultScroll',
  'onDefaultScroll',
  'defaultScrollHook',
  'touchScroll',
  'preventScroll',
]);

export const WX_ENTRY_BOOT_OPTION_KEYS = Object.freeze([
  ...BOOT_ENTRY_OPTION_KEYS,
  ...BOOT_FORWARD_OPTION_KEYS,
]);

const BOOT_OPTION_ALLOWLIST = new Set(WX_ENTRY_BOOT_OPTION_KEYS);

// L3 探针日志前缀与生成启动器（tools/wx-build 的 launcherGameJs）共用同一
// 格式契约：每行形如 `[audit-wx-build] ...`，其中 AIR1 行固定
// `air1 sections=N bytes=M pool=ok|none poolCount=K name=<id>`，
// wasm/loadFont/canvas2d 行固定 `probe wasm ...` / `probe loadFont ...` /
// `probe canvas2d ...`。纯 Node 单测对本行格式做正则断言，L3 模拟器
// console 过滤只认该前缀（与 M286 取证口径一致）。
export const PROBE_LOG_PREFIX = '[audit-wx-build]';
export const WASM_URL_RE = /\.wasm(?:\.br)?$/i;

const AIR1_FIXED_HEADER_SIZE = 28;
const AIR1_DIRECTORY_ENTRY_SIZE = 20;
const AIR1_SECTION_STRINGS = 0x0002;
const AIR1_STRING_POOL_HEADER_SIZE = 12;

export class WxEntryError extends Error {
  constructor(message, code, cause = undefined) {
    super(message);
    this.name = 'WxEntryError';
    this.code = code || 'WX_ENTRY_ERROR';
    this.errCode = this.code;
    if (cause !== undefined) this.cause = cause;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// M323: strict bootGame option gate (replaces the per-legacy-name rejection
// lists). Unknown/retired option keys fail closed with WX_ENTRY_INVALID_OPTIONS
// before any package asset read; the kernel-only engine has no mode option
// knobs (no JS engine fallback path exists).
function validateBootGameOptions(subName, bootOptions) {
  const unknownKeys = Object.keys(bootOptions)
    .filter((key) => !BOOT_OPTION_ALLOWLIST.has(key))
    .sort();
  if (unknownKeys.length > 0) {
    throw new WxEntryError(
      `bootGame(${subName}): unknown option${unknownKeys.length === 1 ? '' : 's'} ${unknownKeys.map((key) => JSON.stringify(key)).join(', ')} (bootGame options are strictly allowlisted in WX_ENTRY_BOOT_OPTION_KEYS)`,
      'WX_ENTRY_INVALID_OPTIONS',
    );
  }
  // M274: coreWasmModule must be a compiled WebAssembly.Module (or absent).
  // Reject arbitrary objects (e.g. a plain { exports } bag) fail-closed before
  // any package asset read so untrusted boot options can never reach
  // createWxAirBoot's module-instantiation path.
  if (bootOptions.coreWasmModule !== undefined && bootOptions.coreWasmModule !== null) {
    const isCompiledModule = typeof WebAssembly !== 'undefined'
      && typeof WebAssembly.Module === 'function'
      && bootOptions.coreWasmModule instanceof WebAssembly.Module;
    if (!isCompiledModule) {
      throw new WxEntryError(
        `bootGame(${subName}): options.coreWasmModule must be a compiled WebAssembly.Module (got ${typeof bootOptions.coreWasmModule})`,
        'WX_ENTRY_INVALID_OPTIONS',
      );
    }
  }
}

function normalizeRoot(root) {
  return String(root).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function joinPosix(a, b) {
  const left = String(a).replace(/\/+$/, '');
  const right = String(b).replace(/^\/+/, '');
  return left ? `${left}/${right}` : right;
}

function normalizePackageRelativePath(relPath) {
  const rel = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!rel || rel.split('/').includes('..')) return null;
  return rel;
}

function readSyncBytes(fsManager, filePath, label) {
  if (!fsManager || typeof fsManager.readFileSync !== 'function') {
    throw new WxEntryError(`${label}: wx.getFileSystemManager().readFileSync is unavailable`, 'WX_ENTRY_FS_UNAVAILABLE');
  }
  let out;
  try {
    out = fsManager.readFileSync(filePath);
  } catch (e) {
    // 保留宿主错误码语义，包装为 entry 错误便于上层分流。
    const err = new WxEntryError(`${label}: readFileSync failed for ${filePath}: ${e && e.message ? e.message : String(e)}`, (e && e.errCode) || 'WX_ENTRY_READ_FAILED');
    err.cause = e;
    throw err;
  }
  if (out instanceof ArrayBuffer) return new Uint8Array(out);
  if (out instanceof Uint8Array) return out;
  if (ArrayBuffer.isView(out)) return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  throw new WxEntryError(`${label}: readFileSync returned non-byte value for ${filePath}`, 'WX_ENTRY_INVALID_BYTES');
}

// Pure-JS UTF-8 decoder (no TextDecoder dependency): malformed sequences become
// U+FFFD, 4-byte sequences produce surrogate pairs.
function decodeUtf8Bytes(bytes) {
  const out = [];
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out.push(String.fromCharCode(b0));
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < len && (bytes[i + 1] & 0xc0) === 0x80) {
      const cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      if (cp < 0x80) out.push('\ufffd');
      else out.push(String.fromCharCode(cp));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < len
      && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
      const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) out.push('\ufffd');
      else out.push(String.fromCharCode(cp));
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < len
      && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80 && (bytes[i + 3] & 0xc0) === 0x80) {
      let cp = ((b0 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        out.push('\ufffd');
      } else {
        cp -= 0x10000;
        out.push(String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)));
      }
      i += 4;
    } else {
      out.push('\ufffd');
      i += 1;
    }
  }
  return out.join('');
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

function isValidFaf1(bytes) {
  // M323: FAF1 v2 only. FAF1 v1 (px-layout legacy format) is retired at the
  // wx entry gate fail-closed; bakers emit v2 since M160 and decodeFontAsset/
  // the layout kernel remain the only places that still read v1.
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 128
    || bytes[0] !== 0x46 || bytes[1] !== 0x41 || bytes[2] !== 0x46 || bytes[3] !== 0x31
    || readU32LE(bytes, 4) !== 2
    || readU32LE(bytes, 12) !== 128
    || readU32LE(bytes, 16) !== bytes.byteLength) return false;
  // v2 checksum: FNV-1a32 over the whole buffer [0, totalBytes) with the
  // four checksum bytes 104..107 fed as zero (see font-asset codec).
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    hash ^= (i >= 104 && i < 108) ? 0 : bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) === readU32LE(bytes, 104);
}

// Canonical read-only AIR1 container reader (28B fixed header + 20B directory
// entries; little endian). Single source of truth: tools/wx-build/air1-container.mjs
// imports this function and wraps it in IrContainer, so the wx runtime and the
// build tools share one header/directory parser. This module stays import-free
// (it is bundled into the wx engine bundle). Pure data decoding: header,
// directory bounds, 4-byte alignment, stride/count consistency and overlap.
export function openAir1Container(source, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const bytes = source instanceof Uint8Array
    ? source
    : (source instanceof ArrayBuffer
      ? new Uint8Array(source)
      : (ArrayBuffer.isView(source)
        ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
        : null));
  if (!bytes || bytes.byteLength < AIR1_FIXED_HEADER_SIZE) {
    throw new Error(`openAir1Container: truncated AIR1 container (${bytes ? bytes.byteLength : 0} B < ${AIR1_FIXED_HEADER_SIZE} B header)`);
  }
  if (bytes[0] !== 0x41 || bytes[1] !== 0x49 || bytes[2] !== 0x52 || bytes[3] !== 0x31) {
    throw new Error('openAir1Container: bad magic (expected AIR1)');
  }
  const formatVersion = readU16LE(bytes, 4);
  const expectedVersion = opts.expectedVersion === undefined ? 1 : opts.expectedVersion;
  if (formatVersion !== expectedVersion) {
    throw new Error(`openAir1Container: unsupported formatVersion ${formatVersion} (expected ${expectedVersion})`);
  }
  const headerSize = readU16LE(bytes, 6);
  if (headerSize % 4 !== 0 || headerSize < AIR1_FIXED_HEADER_SIZE || headerSize > bytes.byteLength) {
    throw new Error(`openAir1Container: invalid headerSize ${headerSize} (file ${bytes.byteLength} B)`);
  }
  const flags = readU32LE(bytes, 8);
  const schemaHash = readU32LE(bytes, 12);
  const engineHash = readU32LE(bytes, 16);
  const fontProfileHash = readU32LE(bytes, 20);
  const sectionCount = readU16LE(bytes, 24);
  const reserved = readU16LE(bytes, 26);
  if (reserved !== 0) {
    throw new Error(`openAir1Container: reserved header field at offset 26 must be 0, got ${reserved}`);
  }
  const directoryEnd = AIR1_FIXED_HEADER_SIZE + sectionCount * AIR1_DIRECTORY_ENTRY_SIZE;
  if (directoryEnd > headerSize) {
    throw new Error(`openAir1Container: section directory (${directoryEnd} B) exceeds headerSize ${headerSize}`);
  }
  const sections = [];
  for (let i = 0; i < sectionCount; i += 1) {
    const dir = AIR1_FIXED_HEADER_SIZE + i * AIR1_DIRECTORY_ENTRY_SIZE;
    const section = {
      index: i,
      sectionType: readU16LE(bytes, dir),
      flags: readU16LE(bytes, dir + 2),
      elementStride: readU32LE(bytes, dir + 4),
      elementCount: readU32LE(bytes, dir + 8),
      byteOffset: readU32LE(bytes, dir + 12),
      byteLength: readU32LE(bytes, dir + 16),
    };
    if (section.byteOffset % 4 !== 0) {
      throw new Error(`openAir1Container: section ${i} byteOffset ${section.byteOffset} is not 4-byte aligned`);
    }
    if (section.byteOffset < headerSize) {
      throw new Error(`openAir1Container: section ${i} byteOffset ${section.byteOffset} overlaps header/directory`);
    }
    if (section.byteOffset > bytes.byteLength || section.byteLength > bytes.byteLength - section.byteOffset) {
      throw new Error(`openAir1Container: section ${i} range [${section.byteOffset}, ${section.byteOffset + section.byteLength}) out of bounds`);
    }
    // Stride/count mismatch is deferred to the deeper section layer for the
    // string pool (nonzero stride means a pool reader owns the layout) and for
    // the 0x0011..0x0013 side-table section kinds.
    const deferToDeeperLayer = section.sectionType === AIR1_SECTION_STRINGS
      ? section.elementStride !== 0
      : section.sectionType >= 0x0011 && section.sectionType <= 0x0013;
    if (
      section.elementStride > 0
      && section.elementCount * section.elementStride !== section.byteLength
      && !deferToDeeperLayer
      && opts.allowInconsistentStrideCount !== true
      && opts.validateStrideCount !== false
    ) {
      throw new Error(
        `openAir1Container: section ${i} elementStride (${section.elementStride}) * elementCount (${section.elementCount}) = ${section.elementCount * section.elementStride} does not match byteLength ${section.byteLength}`,
      );
    }
    sections.push(section);
  }
  const nonEmpty = sections.filter((s) => s.byteLength > 0).slice().sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const prev = nonEmpty[i - 1];
    const cur = nonEmpty[i];
    if (prev.byteOffset + prev.byteLength > cur.byteOffset) {
      throw new Error(`openAir1Container: overlapping sections at byteOffset ${cur.byteOffset} (previous section ends at ${prev.byteOffset + prev.byteLength})`);
    }
  }
  return {
    magic: 'AIR1',
    formatVersion,
    headerSize,
    flags,
    schemaHash,
    engineHash,
    fontProfileHash,
    sectionCount,
    sections,
    bytes,
  };
}

function openStringPoolReader(container, section) {
  const bytes = container.bytes;
  const base = section.byteOffset;
  const end = base + section.byteLength;
  if (section.elementStride !== 0) {
    throw new Error(`SEC_STRINGS elementStride ${section.elementStride} != 0`);
  }
  if (section.byteLength < AIR1_STRING_POOL_HEADER_SIZE) {
    throw new Error('SEC_STRINGS section shorter than string pool header');
  }
  const stringCount = readU32LE(bytes, base);
  const unitCount = readU32LE(bytes, base + 4);
  const reserved = readU32LE(bytes, base + 8);
  if (reserved !== 0) throw new Error(`string pool reserved header field must be 0, got ${reserved}`);
  if (stringCount !== section.elementCount) {
    throw new Error(`SEC_STRINGS elementCount ${section.elementCount} != pool stringCount ${stringCount}`);
  }
  const offsetCount = stringCount + 1;
  const offsetsStart = base + AIR1_STRING_POOL_HEADER_SIZE;
  const unitsStart = offsetsStart + offsetCount * 4;
  const totalBytes = AIR1_STRING_POOL_HEADER_SIZE + offsetCount * 4 + unitCount * 2;
  if (totalBytes > section.byteLength) {
    throw new Error(`string pool byte length ${totalBytes} exceeds SEC_STRINGS section ${section.byteLength}`);
  }
  if (unitsStart + unitCount * 2 > end) {
    throw new Error('string pool units exceed SEC_STRINGS section bounds');
  }
  const offsets = new Uint32Array(offsetCount);
  let prev = 0;
  for (let i = 0; i < offsetCount; i += 1) {
    const value = readU32LE(bytes, offsetsStart + i * 4);
    if (value < prev || value > unitCount) {
      throw new Error(`corrupt string pool offsets[${i}] = ${value} (prev=${prev}, unitCount=${unitCount})`);
    }
    offsets[i] = value;
    prev = value;
  }
  return {
    size: stringCount,
    unitCount,
    sectionInfo: { elementCount: section.elementCount, elementStride: section.elementStride },
    materializeString(index) {
      if (!Number.isInteger(index) || index < 0 || index >= stringCount) {
        throw new RangeError(`materializeString: index ${index} out of range [0, ${stringCount})`);
      }
      const start = offsets[index];
      const stop = offsets[index + 1];
      let text = '';
      for (let off = start; off < stop; off += 1) {
        text += String.fromCharCode(readU16LE(bytes, unitsStart + off * 2));
      }
      return text;
    },
  };
}

export function createBootToken() {
  return { stopped: false, generation: 0 };
}

export function assertTokenLive(token, label) {
  if (!isTokenLive(token)) {
    throw new WxEntryError(`${label || 'wx-entry'}: boot token is stopped (stale generation callback dropped)`, 'WX_ENTRY_BOOT_STOPPED');
  }
}

export function isTokenLive(token) {
  if (!token || typeof token !== 'object') return false;
  if (token.stopped === true) return false;
  if (typeof token.stopped !== 'boolean') return false;
  return true;
}

export function createWxEntry(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('createWxEntry: options must be a plain object');
  const wx = options.wx;
  if (!wx || typeof wx !== 'object') {
    throw new TypeError('createWxEntry: options.wx (host wx object) is required');
  }
  const subpackages = options.subpackages;
  if (!Array.isArray(subpackages) || subpackages.length === 0) {
    throw new TypeError('createWxEntry: options.subpackages must be a non-empty array of { name, root }');
  }
  if (options.createAirBoot !== undefined && options.createAirBoot !== null && typeof options.createAirBoot !== 'function') {
    throw new TypeError('createWxEntry: options.createAirBoot must be a function when provided');
  }
  const defaultCreateAirBoot = typeof options.createAirBoot === 'function' ? options.createAirBoot : null;
  const byName = new Map();
  for (const s of subpackages) {
    if (!isPlainObject(s) || typeof s.name !== 'string' || !s.name || typeof s.root !== 'string' || !s.root) {
      throw new TypeError('createWxEntry: each subpackage must be { name: string, root: string }');
    }
    if (byName.has(s.name)) throw new TypeError(`createWxEntry: duplicate subpackage name "${s.name}"`);
    byName.set(s.name, { name: s.name, root: normalizeRoot(s.root), independent: s.independent === true });
  }
  const raf = typeof options.requestAnimationFrame === 'function'
    ? options.requestAnimationFrame
    : (typeof wx.requestAnimationFrame === 'function' ? wx.requestAnimationFrame.bind(wx) : null);
  const cancelRaf = typeof options.cancelAnimationFrame === 'function'
    ? options.cancelAnimationFrame
    : (typeof wx.cancelAnimationFrame === 'function' ? wx.cancelAnimationFrame.bind(wx) : null);
  const setTimeoutFn = typeof options.setTimeout === 'function'
    ? options.setTimeout
    : (typeof setTimeout === 'function' ? setTimeout : null);
  const clearTimeoutFn = typeof options.clearTimeout === 'function'
    ? options.clearTimeout
    : (typeof clearTimeout === 'function' ? clearTimeout : null);

  const loaded = new Set();
  let generation = 0;
  let currentToken = null;
  let currentController = null;
  const pendingTimers = new Set();

  function getFileSystemManager() {
    return typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
  }

  function readPackagePath(relPath, label) {
    const rel = normalizePackageRelativePath(relPath);
    if (!rel) {
      throw new WxEntryError(`${label || 'readPackagePath'}: invalid relative path "${String(relPath)}"`, 'WX_ENTRY_INVALID_PATH');
    }
    return readSyncBytes(getFileSystemManager(), rel, label || `readPackagePath(${rel})`);
  }

  function loadSubpackageAsync(name) {
    return new Promise((resolve, reject) => {
      const decl = byName.get(name);
      if (!decl) {
        reject(new WxEntryError(`loadSubpackage: unknown subpackage "${name}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND'));
        return;
      }
      if (loaded.has(name)) { resolve(decl); return; }
      if (typeof wx.loadSubpackage !== 'function') {
        reject(new WxEntryError('loadSubpackage: wx.loadSubpackage is unavailable', 'WX_ENTRY_LOAD_SUBPACKAGE_UNAVAILABLE'));
        return;
      }
      let settled = false;
      try {
        wx.loadSubpackage({
          name,
          success(res) {
            if (settled) return;
            settled = true;
            loaded.add(name);
            resolve({ ...decl, result: res });
          },
          fail(err) {
            if (settled) return;
            settled = true;
            const e = new WxEntryError(`loadSubpackage(${name}) failed: ${err && (err.errMsg || err.message) ? (err.errMsg || err.message) : String(err)}`, 'WX_ENTRY_LOAD_SUBPACKAGE_FAILED', err);
            if (err && err.errCode !== undefined) e.hostErrCode = err.errCode;
            reject(e);
          },
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(new WxEntryError(`loadSubpackage(${name}) threw: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_LOAD_SUBPACKAGE_FAILED', err));
        }
      }
    });
  }

  function preDownloadSubpackageAsync(name) {
    return new Promise((resolve, reject) => {
      if (!byName.has(name)) {
        reject(new WxEntryError(`preDownloadSubpackage: unknown subpackage "${name}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND'));
        return;
      }
      if (typeof wx.preDownloadSubpackage !== 'function') {
        // 旧基础库无 preDownload：诚实拒绝，不偷偷走 loadSubpackage 执行。
        reject(new WxEntryError('preDownloadSubpackage: wx.preDownloadSubpackage is unavailable (requires base library >= 3.4.9)', 'WX_ENTRY_PREDOWNLOAD_UNAVAILABLE'));
        return;
      }
      let settled = false;
      try {
        wx.preDownloadSubpackage({
          name,
          success(res) { if (!settled) { settled = true; resolve(res); } },
          fail(err) {
            if (settled) return;
            settled = true;
            const e = new WxEntryError(`preDownloadSubpackage(${name}) failed`, 'WX_ENTRY_PREDOWNLOAD_FAILED', err);
            if (err && err.errCode !== undefined) e.hostErrCode = err.errCode;
            reject(e);
          },
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(new WxEntryError(`preDownloadSubpackage(${name}) threw: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PREDOWNLOAD_FAILED', err));
        }
      }
    });
  }

  function readPackageFile(subName, relPath) {
    const decl = byName.get(subName);
    if (!decl) throw new WxEntryError(`readPackageFile: unknown subpackage "${subName}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
    if (!loaded.has(subName)) {
      throw new WxEntryError(`readPackageFile: subpackage "${subName}" is not loaded yet (call loadSubpackage first)`, 'WX_ENTRY_SUBPACKAGE_NOT_LOADED');
    }
    const rel = normalizePackageRelativePath(relPath);
    if (!rel) {
      throw new WxEntryError(`readPackageFile: invalid relative path "${String(relPath)}"`, 'WX_ENTRY_INVALID_PATH');
    }
    const full = joinPosix(decl.root, rel);
    return readSyncBytes(getFileSystemManager(), full, `readPackageFile(${subName})`);
  }

  function readAir1Package(subName, relPath = 'package.bin') {
    const bytes = readPackageFile(subName, relPath);
    let container;
    try {
      container = openAir1Container(bytes);
    } catch (e) {
      const err = new WxEntryError(`readAir1Package(${subName}/${relPath}): openContainer failed: ${e && e.message ? e.message : String(e)}`, 'WX_ENTRY_AIR1_OPEN_FAILED');
      err.cause = e;
      throw err;
    }
    let strings = null;
    const secIdx = container.sections.findIndex((s) => s.sectionType === AIR1_SECTION_STRINGS);
    if (secIdx >= 0) {
      try {
        strings = openStringPoolReader(container, container.sections[secIdx]);
      } catch (e) {
        const err = new WxEntryError(`readAir1Package(${subName}/${relPath}): string pool reader failed: ${e && e.message ? e.message : String(e)}`, 'WX_ENTRY_STRING_POOL_FAILED');
        err.cause = e;
        throw err;
      }
    }
    return { container, strings, bytes };
  }

  // Phase E AIR1 boot: read the baked HTML document (default template.html) and
  // optional packaged font bytes, then boot the shared AIR1 runtime through the
  // injected createWxAirBoot (engine-entry wires the canonical wx-air-boot).
  async function bootGame(subName, bootOptions = {}) {
    if (!isPlainObject(bootOptions)) throw new TypeError('bootGame: options must be a plain object');
    const decl = byName.get(subName);
    if (!decl) throw new WxEntryError(`bootGame: unknown subpackage "${subName}"`, 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
    if (!loaded.has(subName)) {
      throw new WxEntryError(`bootGame: subpackage "${subName}" is not loaded yet (call loadSubpackage first)`, 'WX_ENTRY_SUBPACKAGE_NOT_LOADED');
    }
    validateBootGameOptions(subName, bootOptions);
    const createAirBoot = bootOptions.createAirBoot !== undefined && bootOptions.createAirBoot !== null
      ? bootOptions.createAirBoot
      : defaultCreateAirBoot;
    if (typeof createAirBoot !== 'function') {
      throw new WxEntryError('bootGame: no AIR1 boot factory available (pass options.createAirBoot or use the engine-entry createWxEntry wrapper)', 'WX_ENTRY_AIR_BOOT_UNAVAILABLE');
    }
    const token = bootOptions.token !== undefined ? bootOptions.token : currentToken;
    if (token && token.stopped === true) {
      throw new WxEntryError('bootGame: boot token is stopped (stale generation callback dropped)', 'WX_ENTRY_BOOT_STOPPED');
    }
    // Phase F precompiled rules (fail-closed, no CSS text fallback): the
    // subpackage ships a baked APR1 table (games/<id>/rules.apr1) consumed
    // directly by the assembly. A missing artifact throws instead of silently
    // falling back to CSS text compilation; the retired CSS-text switches and
    // strictFontAsset (M273) fail closed as unknown options in
    // validateBootGameOptions above.
    const explicitPrecompiledRules = bootOptions.precompiledRules !== undefined && bootOptions.precompiledRules !== null;
    let precompiledRules;
    let rulesFromPackage = false;
    if (!explicitPrecompiledRules) {
      const rawRulesPath = bootOptions.precompiledRulesPath !== undefined && bootOptions.precompiledRulesPath !== null
        ? bootOptions.precompiledRulesPath
        : (bootOptions.rulesPath !== undefined && bootOptions.rulesPath !== null
          ? bootOptions.rulesPath
          : WX_ENTRY_DEFAULT_RULES_PATH);
      const rulesPath = normalizePackageRelativePath(rawRulesPath);
      if (!rulesPath) {
        throw new WxEntryError(`bootGame(${subName}): invalid precompiledRulesPath "${String(rawRulesPath)}"`, 'WX_ENTRY_INVALID_PATH');
      }
      let rulesBytes;
      try {
        rulesBytes = readPackageFile(subName, rulesPath);
      } catch (e) {
        const err = new WxEntryError(
          `bootGame(${subName}): precompiled rules "${rulesPath}" are missing from the subpackage package (${e && e.message ? e.message : String(e)}); bake them at build time (tools/wx-build writes games/<id>/${WX_ENTRY_DEFAULT_RULES_PATH}); CSS text compilation fallback is forbidden`,
          'WX_ENTRY_PRECOMPILED_RULES_REQUIRED',
        );
        err.cause = e;
        throw err;
      }
      if (!rulesBytes || rulesBytes.byteLength < 16
        || rulesBytes[0] !== 0x41 || rulesBytes[1] !== 0x50 || rulesBytes[2] !== 0x52 || rulesBytes[3] !== 0x31) {
        throw new WxEntryError(
          `bootGame(${subName}): precompiled rules "${rulesPath}" are not valid APR1 bytes (magic/header check failed)`,
          'WX_ENTRY_PRECOMPILED_RULES_INVALID',
        );
      }
      precompiledRules = rulesBytes;
      rulesFromPackage = true;
    }
    const explicitKeyframes = (bootOptions.keyframesOf !== undefined && bootOptions.keyframesOf !== null)
      || (bootOptions.getKeyframes !== undefined && bootOptions.getKeyframes !== null)
      || (bootOptions.keyframes !== undefined && bootOptions.keyframes !== null);
    const explicitKeyframesPath = bootOptions.keyframesPath !== undefined && bootOptions.keyframesPath !== null;
    let keyframesSidecar;
    if (!explicitKeyframes && (rulesFromPackage || explicitKeyframesPath)) {
      const rawKeyframesPath = explicitKeyframesPath ? bootOptions.keyframesPath : WX_ENTRY_DEFAULT_KEYFRAMES_PATH;
      const keyframesPath = normalizePackageRelativePath(rawKeyframesPath);
      if (!keyframesPath) {
        throw new WxEntryError(`bootGame(${subName}): invalid keyframesPath "${String(rawKeyframesPath)}"`, 'WX_ENTRY_INVALID_PATH');
      }
      let keyframesBytes;
      try {
        keyframesBytes = readPackageFile(subName, keyframesPath);
      } catch (e) {
        const err = new WxEntryError(
          `bootGame(${subName}): @keyframes sidecar "${keyframesPath}" is missing from the subpackage package (${e && e.message ? e.message : String(e)}); switching to precompiled rules must never silently drop animations (bake it with tools/wx-build or pass an explicit keyframesOf/getKeyframes provider)`,
          'WX_ENTRY_KEYFRAMES_REQUIRED',
        );
        err.cause = e;
        throw err;
      }
      let parsed;
      try {
        parsed = JSON.parse(decodeUtf8Bytes(keyframesBytes));
      } catch (e) {
        const err = new WxEntryError(
          `bootGame(${subName}): @keyframes sidecar "${keyframesPath}" is not valid JSON: ${e && e.message ? e.message : String(e)}`,
          'WX_ENTRY_KEYFRAMES_INVALID',
        );
        err.cause = e;
        throw err;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || parsed.version !== 1 || !Array.isArray(parsed.keyframes)) {
        throw new WxEntryError(
          `bootGame(${subName}): @keyframes sidecar "${keyframesPath}" must be { version: 1, keyframes: [...] }`,
          'WX_ENTRY_KEYFRAMES_INVALID',
        );
      }
      for (let i = 0; i < parsed.keyframes.length; i += 1) {
        const block = parsed.keyframes[i];
        const validBlock = isPlainObject(block)
          && typeof block.name === 'string' && block.name.trim().length > 0
          && Array.isArray(block.frames) && block.frames.length > 0
          && block.frames.every((frame) => isPlainObject(frame)
            && typeof frame.offset === 'number' && Number.isFinite(frame.offset)
            && frame.offset >= 0 && frame.offset <= 1
            && isPlainObject(frame.declarations)
            && Object.keys(frame.declarations).length > 0
            && Object.keys(frame.declarations).every((prop) => prop.length > 0 && typeof frame.declarations[prop] === 'string'));
        if (!validBlock) {
          throw new WxEntryError(
            `bootGame(${subName}): @keyframes sidecar "${keyframesPath}" block ${i} is malformed`,
            'WX_ENTRY_KEYFRAMES_INVALID',
          );
        }
      }
      keyframesSidecar = parsed.keyframes;
    }
    let html;
    if (typeof bootOptions.html === 'string') {
      html = bootOptions.html;
    } else {
      const templatePath = bootOptions.templatePath === undefined || bootOptions.templatePath === null
        ? WX_ENTRY_DEFAULT_TEMPLATE_PATH
        : bootOptions.templatePath;
      let templateBytes;
      try {
        templateBytes = readPackageFile(subName, templatePath);
      } catch (e) {
        const err = new WxEntryError(
          `bootGame(${subName}): HTML template "${String(templatePath)}" is missing from the subpackage package (${e && e.message ? e.message : String(e)}); ship a baked template.html next to package.bin`,
          'WX_ENTRY_TEMPLATE_REQUIRED',
        );
        err.cause = e;
        throw err;
      }
      html = decodeUtf8Bytes(templateBytes);
    }
    const fontFamily = typeof bootOptions.fontFamily === 'string' && bootOptions.fontFamily.trim().length > 0
      ? bootOptions.fontFamily.trim()
      : WX_ENTRY_DEFAULT_FONT_FAMILY;
    // Phase F F-3 final form: the packaged FontAsset (default font.faf1, FAF1
    // v2 only) is the only metrics source and is required fail-closed. The
    // legacy .ttf font source keys (fontPath/fontFaces/faces/fontBytes) are
    // retired and fail closed as unknown options in validateBootGameOptions;
    // explicit fontAsset/fontAssets or fontAssetPath select the FontAsset source.
    const explicitFontAsset = (bootOptions.fontAsset !== undefined && bootOptions.fontAsset !== null)
      || (bootOptions.fontAssets !== undefined && bootOptions.fontAssets !== null);
    const explicitFontAssetPath = bootOptions.fontAssetPath !== undefined && bootOptions.fontAssetPath !== null;
    if (explicitFontAsset && explicitFontAssetPath) {
      throw new WxEntryError(`bootGame(${subName}): fontAsset/fontAssets and fontAssetPath cannot be combined`, 'WX_ENTRY_FONT_ASSET_CONFLICT');
    }
    let packagedFontAsset;
    if (!explicitFontAsset) {
      const rawFontAssetPath = explicitFontAssetPath ? bootOptions.fontAssetPath : WX_ENTRY_DEFAULT_FONT_ASSET_PATH;
      const fontAssetPath = normalizePackageRelativePath(rawFontAssetPath);
      if (!fontAssetPath) {
        throw new WxEntryError(`bootGame(${subName}): invalid fontAssetPath "${String(rawFontAssetPath)}"`, 'WX_ENTRY_INVALID_PATH');
      }
      let fontAssetBytes;
      try {
        fontAssetBytes = readPackageFile(subName, fontAssetPath);
      } catch (e) {
        const err = new WxEntryError(
          `bootGame(${subName}): FontAsset "${fontAssetPath}" is missing from the subpackage package (${e && e.message ? e.message : String(e)}); bake games/<id>/${WX_ENTRY_DEFAULT_FONT_ASSET_PATH} (FAF1) at build time`,
          'WX_ENTRY_FONT_ASSET_REQUIRED',
        );
        err.cause = e;
        throw err;
      }
      if (!isValidFaf1(fontAssetBytes)) {
        throw new WxEntryError(`bootGame(${subName}): FontAsset "${fontAssetPath}" is not valid FAF1 v2 (version 2 required; magic/version/header/checksum)`, 'WX_ENTRY_FONT_ASSET_INVALID');
      }
      packagedFontAsset = fontAssetBytes;
    }
    // M323: explicit forward allowlist — only declared bootGame forward keys
    // are copied verbatim into createWxAirBoot options (entry-only keys stay
    // internal; unknown keys were rejected by validateBootGameOptions above).
    const airOptions = {};
    for (const key of BOOT_FORWARD_OPTION_KEYS) {
      if (Object.prototype.hasOwnProperty.call(bootOptions, key)) airOptions[key] = bootOptions[key];
    }
    if (precompiledRules !== undefined) airOptions.precompiledRules = precompiledRules;
    if (keyframesSidecar !== undefined) airOptions.keyframes = keyframesSidecar;
    if (packagedFontAsset !== undefined) {
      airOptions.fontAsset = packagedFontAsset;
      airOptions.fontAssetFamily = bootOptions.fontAssetFamily !== undefined && bootOptions.fontAssetFamily !== null
        ? bootOptions.fontAssetFamily
        : fontFamily;
    }
    airOptions.wx = wx;
    airOptions.html = html;
    airOptions.fontFamily = fontFamily;
    // M186/M223/M323: the single unified core is the only wasm boot source;
    // standalone layout/font wasm options were retired and fail closed as
    // unknown options in validateBootGameOptions above.
    const explicitCoreWasmPath = bootOptions.coreWasmPackagePath !== undefined && bootOptions.coreWasmPackagePath !== null;
    airOptions.coreWasmPackagePath = explicitCoreWasmPath ? bootOptions.coreWasmPackagePath : WX_ENTRY_DEFAULT_CORE_WASM_PATH;
    let controller;
    try {
      controller = await createAirBoot(airOptions);
    } catch (e) {
      if (e instanceof WxEntryError) throw e;
      throw new WxEntryError(
        `bootGame(${subName}): createWxAirBoot failed: ${e && e.message ? e.message : String(e)}`,
        (e && typeof e.code === 'string') ? e.code : 'WX_ENTRY_AIR_BOOT_FAILED',
        e,
      );
    }
    if (token && token.stopped === true) {
      try {
        if (controller && typeof controller.dispose === 'function') controller.dispose();
      } catch (disposeErr) {
        throw new WxEntryError('bootGame: dispose after stopped token failed', 'WX_ENTRY_DISPOSE_FAILED', disposeErr);
      }
      throw new WxEntryError('bootGame: boot token was stopped before the AIR1 boot resolved', 'WX_ENTRY_BOOT_STOPPED');
    }
    if (currentController && currentController !== controller) {
      const previous = currentController;
      currentController = null;
      try {
        if (typeof previous.dispose === 'function') previous.dispose();
      } catch (disposeErr) {
        throw new WxEntryError('bootGame: dispose of previous controller failed', 'WX_ENTRY_DISPOSE_FAILED', disposeErr);
      }
    }
    currentController = controller;
    return controller;
  }

  // L3 探针（同步）：loadSubpackage 成功后经本 entry 的 readAir1Package
  // 读分包 AIR1（容器头 + SEC_STRINGS 池校验），并按显式参数触达
  // WXWebAssembly.instantiate、wx.loadFont 与 2D canvas measureText。
  // 未显式给出 wasmUrl / fontPath 时对应项为 skipped（非故障，不凭空调用）；
  // 宿主能力缺失报告 unavailable，wx.loadFont 返回 null 如实报告 null。
  // ADR-037：AIR1 读取/解析失败、wasm instantiate 抛错或 reject、loadFont /
  // createCanvas / measureText / log 抛错一律以带 code 与 cause 的
  // WxEntryError fail-closed 抛出，绝不吞错继续、绝不返回 { status: 'error' }
  // 兜底报告、绝不伪造成功。返回值即文档化探针报告通道（非异常路径）。
  function runL3Probe(name, probeOptions = {}) {
    if (!isPlainObject(probeOptions)) throw new TypeError('runL3Probe: options must be a plain object');
    const logFn = typeof probeOptions.log === 'function' ? probeOptions.log : (typeof console !== 'undefined' && console && typeof console.log === 'function' ? console.log.bind(console) : null);
    const lines = [];
    const emit = (msg) => {
      const line = `${PROBE_LOG_PREFIX} ${msg}`;
      lines.push(line);
      if (logFn) {
        try {
          logFn(line);
        } catch (err) {
          throw new WxEntryError(`runL3Probe(${name}): probe log failed: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_LOG_FAILED', err);
        }
      }
    };
    const report = { name: String(name), air1: null, wasm: null, loadFont: null, canvas2d: null, lines };

    let air1Result;
    try {
      air1Result = readAir1Package(name, probeOptions.relPath || 'package.bin');
    } catch (err) {
      throw new WxEntryError(`runL3Probe(${name}): AIR1 probe read failed: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_AIR1_FAILED', err);
    }
    const { container, strings, bytes } = air1Result;
    const poolCount = strings ? strings.size : -1;
    report.air1 = {
      status: 'ok',
      sections: container.sections.length,
      bytes: bytes.byteLength,
      pool: strings ? 'ok' : 'none',
      poolCount,
    };
    emit(`air1 sections=${report.air1.sections} bytes=${report.air1.bytes} pool=${report.air1.pool} poolCount=${poolCount} name=${name}`);

    const wasmHost = probeOptions.wxWebAssembly || (typeof WXWebAssembly !== 'undefined' ? WXWebAssembly : null) || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
    const wasmUrl = typeof probeOptions.wasmUrl === 'string' ? probeOptions.wasmUrl : null;
    if (!wasmHost || typeof wasmHost.instantiate !== 'function') {
      report.wasm = { status: 'unavailable' };
      emit('probe wasm unavailable: no instantiate host');
    } else if (!wasmUrl) {
      report.wasm = { status: 'skipped', reason: 'no wasm asset in package' };
      emit('probe wasm skipped: no wasm asset in package');
    } else if (wasmUrl.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').split('/').includes('..') || !WASM_URL_RE.test(wasmUrl)) {
      throw new WxEntryError(`runL3Probe(${name}): invalid wasmUrl "${wasmUrl}"`, 'WX_ENTRY_PROBE_WASM_INVALID');
    } else {
      const clean = wasmUrl.replace(/^\.\//, '').replace(/^\/+/, '');
      let out;
      try {
        out = wasmHost.instantiate(clean, {});
      } catch (err) {
        throw new WxEntryError(`runL3Probe(${name}): wasm instantiate threw for ${clean}: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_WASM_FAILED', err);
      }
      const done = (res) => {
        const inst = (res && res.instance) || res;
        const exportsList = inst && inst.exports && typeof inst.exports === 'object' ? Object.keys(inst.exports) : [];
        report.wasm = { status: 'ok', url: clean, exports: exportsList };
        emit(`probe wasm instantiate ok: ${clean} exports=${exportsList.join(',')}`);
      };
      if (out && typeof out.then === 'function') {
        out.then(done, (err) => {
          throw new WxEntryError(`runL3Probe(${name}): wasm instantiate rejected for ${clean}: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_WASM_FAILED', err);
        });
        report.wasm = { status: 'pending', url: clean };
      } else {
        done(out);
      }
    }

    if (typeof wx.loadFont !== 'function') {
      report.loadFont = { status: 'unavailable' };
      emit('probe loadFont unavailable');
    } else if (!probeOptions.fontPath) {
      report.loadFont = { status: 'skipped', reason: 'no font asset in package' };
      emit('probe loadFont skipped: no font asset in package');
    } else if (String(probeOptions.fontPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').split('/').includes('..')) {
      throw new WxEntryError(`runL3Probe(${name}): invalid fontPath "${String(probeOptions.fontPath)}"`, 'WX_ENTRY_PROBE_FONT_INVALID');
    } else {
      let family;
      try {
        family = wx.loadFont(probeOptions.fontPath);
      } catch (err) {
        throw new WxEntryError(`runL3Probe(${name}): wx.loadFont threw: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_LOAD_FONT_FAILED', err);
      }
      const ok = typeof family === 'string' && family.length > 0;
      report.loadFont = { status: ok ? 'ok' : 'null', family: ok ? family : null, path: String(probeOptions.fontPath) };
      emit(`probe loadFont family=${ok ? family : (family === null ? 'null' : String(family))}`);
    }

    if (typeof wx.createCanvas !== 'function') {
      report.canvas2d = { status: 'unavailable' };
      emit('probe canvas2d unavailable');
    } else {
      let canvas;
      let ctx;
      try {
        canvas = wx.createCanvas();
        ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
      } catch (err) {
        throw new WxEntryError(`runL3Probe(${name}): wx.createCanvas/getContext failed: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_CANVAS_FAILED', err);
      }
      if (!ctx || typeof ctx.measureText !== 'function') {
        report.canvas2d = { status: 'unavailable' };
        emit('probe canvas2d unavailable');
      } else {
        let width;
        try {
          width = ctx.measureText('Ag').width;
        } catch (err) {
          throw new WxEntryError(`runL3Probe(${name}): measureText failed: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_PROBE_CANVAS_FAILED', err);
        }
        report.canvas2d = { status: 'ok', measureWidth: width };
        emit(`probe canvas2d ok measure=${width}`);
      }
    }

    return report;
  }

  function start() {
    if (currentToken && currentToken.stopped !== true) {
      throw new WxEntryError('wx-entry.start: already started (call stop() before starting a new generation)', 'WX_ENTRY_ALREADY_STARTED');
    }
    generation += 1;
    const token = { stopped: false, generation };
    currentToken = token;
    return token;
  }

  function stop() {
    let disposeError = null;
    if (currentController) {
      const controller = currentController;
      currentController = null;
      try {
        if (typeof controller.dispose === 'function') controller.dispose();
      } catch (err) {
        disposeError = err;
      }
    }
    if (currentToken) {
      currentToken.stopped = true;
    }
    for (const id of pendingTimers) {
      if (!clearTimeoutFn) {
        if (!disposeError) disposeError = new Error('clearTimeout is unavailable on host');
        continue;
      }
      try {
        clearTimeoutFn(id);
      } catch (err) {
        if (!disposeError) disposeError = err;
      }
    }
    pendingTimers.clear();
    currentToken = null;
    if (disposeError) {
      throw new WxEntryError(`stop: cleanup failed: ${disposeError && disposeError.message ? disposeError.message : String(disposeError)}`, 'WX_ENTRY_DISPOSE_FAILED', disposeError);
    }
  }

  function guard(token, fn, label) {
    return function guarded(...args) {
      if (token.stopped === true) return undefined;
      return fn(...args);
    };
  }

  function scheduleGuarded(token, fn, delay) {
    if (token.stopped === true) return undefined;
    if (!setTimeoutFn) {
      throw new WxEntryError('scheduleGuarded: setTimeout is unavailable on host', 'WX_ENTRY_TIMER_UNAVAILABLE');
    }
    const id = setTimeoutFn(() => {
      pendingTimers.delete(id);
      if (token.stopped === true) return;
      fn();
    }, delay === undefined ? 0 : delay);
    pendingTimers.add(id);
    return id;
  }

  function requestFrame(token, cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame: callback must be a function');
    if (!raf) {
      throw new WxEntryError('requestFrame: requestAnimationFrame is unavailable on host', 'WX_ENTRY_RAF_UNAVAILABLE');
    }
    if (token.stopped === true) return 0;
    return raf((ts) => {
      if (token.stopped === true) return;
      cb(ts);
    });
  }

  function cancelFrame(id) {
    if (!cancelRaf) {
      throw new WxEntryError('cancelFrame: cancelAnimationFrame is unavailable on host', 'WX_ENTRY_RAF_UNAVAILABLE');
    }
    if (id) {
      try {
        cancelRaf(id);
      } catch (err) {
        throw new WxEntryError(`cancelFrame(${id}) failed: ${err && err.message ? err.message : String(err)}`, 'WX_ENTRY_RAF_CANCEL_FAILED', err);
      }
    }
  }

  return Object.freeze({
    schemaVersion: WX_ENTRY_SCHEMA_VERSION,
    evidenceLayer: WX_ENTRY_EVIDENCE_LAYER,
    loadSubpackage: loadSubpackageAsync,
    preDownloadSubpackage: preDownloadSubpackageAsync,
    isLoaded(name) { return loaded.has(name); },
    loadedSubpackages() { return [...loaded].sort(); },
    readPackageFile,
    readPackagePath,
    readAir1Package,
    bootGame,
    runL3Probe,
    start,
    stop,
    guard,
    scheduleGuarded,
    requestFrame,
    cancelFrame,
    get generation() { return generation; },
    get currentToken() { return currentToken; },
    get currentController() { return currentController; },
    subpackages() { return [...byName.values()].map((v) => ({ ...v })); },
  });
}

export function createBootTokenEntry(options = {}) {
  const entry = createWxEntry(options);
  return entry;
}
