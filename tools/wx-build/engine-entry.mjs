// audit wx 主包/引擎分包共享入口（tools/wx-build/engine-bundle.mjs 的默认
// 入口）：纯模块导出、无顶层副作用，供 `audit-engine/game.js` 共享引擎分包
// 静态打包（WeChat wx.loadSubpackage 成功时自动执行，并在全局槽
// `__AUDIT_WX_AIR_ENGINE__` 暴露导出命名空间）。
//
// Phase E（M1491）单轨切换：旧 mount/LK2 运行链的导出面（mount 管线、计时、
// 渲染器、kernel 会话、第二字体封装、L1 文本测宽、旧模板加载器）已按蓝图 §6.5
// 删除；本入口只导出与 Web 同一 AIR1 文档树栈的 wx 引擎面：
//   - createWxAirBoot（M1480：VirtualDocument + AirHostPlatform + canonical
//     AirFontShaper wasm，经 createAir1RuntimeAssembly 渲染单一文档树）
//   - wx-entry（纯 JS 包入口：分包加载 / AIR1 容器只读解码 / bootGame）
//   - wx-air-host / wx-air-font / wx-wasm-loader 的运行时工具与常量
//   - AIR1 版引擎级零模板 boot 预热 bootWxAuditEngine / createWxAuditEngineBoot
//     （M186：经 wx-wasm-loader 的 audit-core profile 单次实例化统一
//     audit_core.wasm[.wasm.br]，ABI v3 173 必需导出；不再默认装载两份独立
//     layout/font wasm；不触碰模板/IR，也不依赖旧 kernel 会话或旧字体封装）
//
// 注意：wx-entry.mjs 本身不 import wx-air-boot（避免与 wx-wasm-loader ->
// wx-entry 的 WASM_URL_RE 边形成静态环）；本入口的 createWxEntry 包装器负责
// 注入 createWxAirBoot（单轨，无旧运行时开关）。
// 所有导出均为零 node: 导入、零字符串动态代码求值的纯 JS 模块，可由 M425
// bundler 降级为 ES2018/CommonJS 并满足 WeChat JSVM 禁字符串代码生成。
//
// 证据层级：L1-static-host-shim / L1-static-file-bytes-only（未在 L3/L4 实跑）。

import {
  WX_AIR_BOOT_ERROR_CODES,
  WX_AIR_BOOT_EVIDENCE_LAYER,
  WX_AIR_BOOT_SCHEMA_VERSION,
  WxAirBootError,
  createWxAirBoot,
} from '../../src/platform/wx/wx-air-boot.mjs';
import {
  WX_AIR_HOST_ERROR_CODES,
  WX_AIR_HOST_EVIDENCE_LAYER,
  WxAirHostError,
  createWxAirHost,
} from '../../src/platform/wx/wx-air-host.mjs';
import {
  WX_AIR_FONT_CORE_PACKAGE_PATH,
  WX_AIR_FONT_CORE_PROFILE,
  WX_AIR_FONT_ERROR_CODES,
  WX_AIR_FONT_EVIDENCE_LAYER,
  WX_AIR_FONT_SCHEMA_VERSION,
  WxAirFontError,
  createWxFontShaper,
} from '../../src/platform/wx/wx-air-font.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_HIT_EXPORTS,
  AUDIT_CORE_LAYOUT_EXPORTS,
  AUDIT_CORE_FONT_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_BITS,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_PROFILE,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_ERROR_CODES,
  WX_WASM_LOADER_EVIDENCE_LAYER,
  WX_WASM_LOADER_SCHEMA_VERSION,
  WxWasmLoaderError,
  cleanPackageWasmPath,
  compileWxCoreWasmModule,
  instantiateWxWasm,
  loadWxCoreWasm,
  validateWasmExports,
  validateWxCoreWasmModule,
  verifyCoreWasmAbi,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  PROBE_LOG_PREFIX,
  WASM_URL_RE,
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
  WX_ENTRY_DEFAULT_CORE_WASM_PATH,
  WX_ENTRY_DEFAULT_FONT_ASSET_PATH,
  WX_ENTRY_DEFAULT_FONT_FAMILY,
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
  WX_ENTRY_KEYFRAMES_FORMAT,
  WX_ENTRY_EVIDENCE_LAYER,
  WX_ENTRY_SCHEMA_VERSION,
  WxEntryError,
  assertTokenLive,
  createBootToken,
  createBootTokenEntry,
  createWxEntry as createBaseWxEntry,
  isTokenLive,
} from '../../src/platform/wx/wx-entry.mjs';

export const WX_ENGINE_ENTRY_SCHEMA_VERSION = 'audit-wx-engine-entry/2';
export const WX_ENGINE_ENTRY_EVIDENCE_LAYER = 'L1-static-host-shim';

export * as wxAirBoot from '../../src/platform/wx/wx-air-boot.mjs';
export * as wxAirHost from '../../src/platform/wx/wx-air-host.mjs';
export * as wxAirFont from '../../src/platform/wx/wx-air-font.mjs';
export * as wxWasmLoader from '../../src/platform/wx/wx-wasm-loader.mjs';

export {
  WX_AIR_BOOT_ERROR_CODES,
  WX_AIR_BOOT_EVIDENCE_LAYER,
  WX_AIR_BOOT_SCHEMA_VERSION,
  WxAirBootError,
  createWxAirBoot,
};

export {
  WX_AIR_HOST_ERROR_CODES,
  WX_AIR_HOST_EVIDENCE_LAYER,
  WxAirHostError,
  createWxAirHost,
};

export {
  WX_AIR_FONT_CORE_PACKAGE_PATH,
  WX_AIR_FONT_CORE_PROFILE,
  WX_AIR_FONT_ERROR_CODES,
  WX_AIR_FONT_EVIDENCE_LAYER,
  WX_AIR_FONT_SCHEMA_VERSION,
  WxAirFontError,
  createWxFontShaper,
};

export {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_FONT_EXPORTS,
  AUDIT_CORE_HIT_EXPORTS,
  AUDIT_CORE_LAYOUT_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_BITS,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_PROFILE,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_ERROR_CODES,
  WX_WASM_LOADER_EVIDENCE_LAYER,
  WX_WASM_LOADER_SCHEMA_VERSION,
  WxWasmLoaderError,
  cleanPackageWasmPath,
  instantiateWxWasm,
  loadWxCoreWasm,
  validateWasmExports,
  verifyCoreWasmAbi,
};

export {
  PROBE_LOG_PREFIX,
  WASM_URL_RE,
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
  WX_ENTRY_DEFAULT_CORE_WASM_PATH,
  WX_ENTRY_DEFAULT_FONT_ASSET_PATH,
  WX_ENTRY_DEFAULT_FONT_FAMILY,
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
  WX_ENTRY_KEYFRAMES_FORMAT,
  WX_ENTRY_EVIDENCE_LAYER,
  WX_ENTRY_SCHEMA_VERSION,
  WxEntryError,
  assertTokenLive,
  createBootToken,
  createBootTokenEntry,
  isTokenLive,
};

function isPlainOptions(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Phase E wx 运行时入口：与 wx-entry 同一实现，只额外把 canonical createWxAirBoot
// 注入 bootGame（单轨：无 legacy mount 开关，调用方仍可显式 options.createAirBoot
// 覆盖用于测试）。
export function createWxEntry(options = {}) {
  if (!isPlainOptions(options)) {
    return createBaseWxEntry(options);
  }
  const createAirBoot = options.createAirBoot !== undefined && options.createAirBoot !== null
    ? options.createAirBoot
    : createWxAirBoot;
  return createBaseWxEntry({ ...options, createAirBoot });
}

// ---------------------------------------------------------------------------
// AIR1 引擎级零模板 boot 预热（M437 语义在 Phase E 的 AIR1 接线；M186 单核化）
// ---------------------------------------------------------------------------

export const WX_ENGINE_BOOT_SCHEMA_VERSION = 'audit-wx-air-prewarm/1';
export const WX_ENGINE_BOOT_EVIDENCE_LAYER = 'L1-static-host-shim';
export const BOOT_PREWARM_LOG_PREFIX = '[audit-wx-engine]';
// M186/M223: single unified persistent core prewarm (audit_core.wasm,
// `.wasm.br` twin fallback); standalone layout/font wasm paths were retired.
export const BOOT_PREWARM_WASM_PATHS = Object.freeze({
  core: WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
  coreBr: WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
});
export const BOOT_PREWARM_PROFILES = Object.freeze({
  core: 'audit-core',
});

export const WX_ENGINE_BOOT_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_ENGINE_BOOT_INVALID_OPTIONS',
  CLOCK_INVALID: 'WX_ENGINE_BOOT_CLOCK_INVALID',
  WASM_CORE_FAILED: 'WX_ENGINE_BOOT_WASM_CORE_FAILED',
  BOOT_FAILED: 'WX_ENGINE_BOOT_FAILED',
});

export const BOOT_PREWARM_STAGES = Object.freeze({
  OPTIONS: 'options',
  CLOCK: 'clock',
  WASM_CORE: 'wasm-core',
  BOOT: 'boot',
});

// docs/06 §2.4.3 边界披露：仅引擎级零模板预热，模板/布局/绘制/字形/atlas 均未触碰。
export const BOOT_PREWARM_BOUNDARY = Object.freeze({
  scope: 'engine-level-zero-template-prewarm-air1',
  templateDataTouched: false,
  templatesCompiled: 0,
  templateLayoutPerformed: false,
  templateDrawPerformed: false,
  glyphAtlasBuilt: false,
  includedIn20msGate: false,
  countedInColdMountSyncMs: false,
  completedBeforeFirstMount: true,
});

export class WxEngineBootError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'WxEngineBootError';
    this.code = code || 'WX_ENGINE_BOOT_ERROR';
    this.errCode = this.code;
    this.ok = false;
    if (details && typeof details === 'object') {
      for (const key of ['stage', 'logLine', 'timingsMs', 'causeCode', 'cause']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

class BootFailure {
  constructor(stage, code, cause, message) {
    this.stage = stage;
    this.code = code;
    this.cause = cause || null;
    this.message = message || errorMessage(cause);
  }
}

function errorMessage(err) {
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.length > 0) return err.message;
  return String(err);
}

function describeValue(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
  return `${typeof v}(${String(v)})`;
}

function optionError(message) {
  return new WxEngineBootError(`bootWxAuditEngine: ${message}`, WX_ENGINE_BOOT_ERROR_CODES.INVALID_OPTIONS, {
    stage: BOOT_PREWARM_STAGES.OPTIONS,
  });
}

function resolveClock(clock) {
  if (clock === undefined || clock === null) {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return { now: () => performance.now(), source: 'performance' };
    }
    return { now: () => Date.now(), source: 'date' };
  }
  if (!isPlainOptions(clock) || typeof clock.now !== 'function') {
    throw new WxEngineBootError(
      `bootWxAuditEngine: options.clock must expose now() (got ${describeValue(clock)})`,
      WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID,
      { stage: BOOT_PREWARM_STAGES.CLOCK },
    );
  }
  const source = clock.source === 'injected' ? 'injected' : 'injected';
  return { now: () => clock.now(), source };
}

function readClockValue(clock) {
  let value;
  try {
    value = clock.now();
  } catch (err) {
    throw new BootFailure(BOOT_PREWARM_STAGES.CLOCK, WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, err, `clock.now() threw: ${errorMessage(err)}`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BootFailure(BOOT_PREWARM_STAGES.CLOCK, WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, null, `clock.now() must return a finite number, got ${describeValue(value)}`);
  }
  return value;
}

function roundMs(value) {
  return Math.round(value * 1e6) / 1e6;
}

function elapsedMs(label, start, end) {
  const delta = end - start;
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta < 0) {
    throw new BootFailure(
      BOOT_PREWARM_STAGES.CLOCK,
      WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID,
      null,
      `${label} must be finite and >= 0 (start=${describeValue(start)}, end=${describeValue(end)})`,
    );
  }
  return roundMs(delta);
}

function formatTiming(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'null';
}

function sanitizeLogMessage(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function emitLog(logFn, line) {
  if (typeof logFn !== 'function') return;
  try {
    logFn(line);
  } catch {
    /* 日志失败绝不掩盖 boot 结果或原始错误 */
  }
}

function formatSuccessLogLine(t) {
  return `${BOOT_PREWARM_LOG_PREFIX} boot prewarm ok`
    + ` bootPrewarmMs=${formatTiming(t.bootPrewarmMs)}`
    + ` wasmCoreMs=${formatTiming(t.wasmCoreMs)}`
    + ` moduleLoadMs=${formatTiming(t.moduleLoadMs)}`
    + ` clock=${t.clock}`;
}

function formatFailureLogLine(failure, timings, clockSource) {
  return `${BOOT_PREWARM_LOG_PREFIX} boot prewarm failed stage=${failure.stage} code=${failure.code}`
    + ` bootPrewarmMs=null wasmCoreMs=null moduleLoadMs=${formatTiming(timings.moduleLoadMs)} clock=${clockSource}`
    + ` message=${sanitizeLogMessage(failure.message)}`;
}

function resolvePrewarmHost(options) {
  if (options.host !== undefined && options.host !== null) {
    if (typeof options.host.instantiate !== 'function') {
      throw optionError('options.host must expose instantiate()');
    }
    return options.host;
  }
  const wxHost = options.wx !== undefined && options.wx !== null
    ? options.wx
    : (typeof wx !== 'undefined' && wx ? wx : null);
  if (wxHost && typeof wxHost === 'object') {
    if (wxHost.WXWebAssembly && typeof wxHost.WXWebAssembly.instantiate === 'function') return wxHost.WXWebAssembly;
    if (wxHost.WebAssembly && typeof wxHost.WebAssembly.instantiate === 'function') return wxHost.WebAssembly;
  }
  if (options.wxWebAssembly && typeof options.wxWebAssembly.instantiate === 'function') return options.wxWebAssembly;
  if (options.WXWebAssembly && typeof options.WXWebAssembly.instantiate === 'function') return options.WXWebAssembly;
  if (typeof WXWebAssembly !== 'undefined' && WXWebAssembly && typeof WXWebAssembly.instantiate === 'function') return WXWebAssembly;
  if (typeof WebAssembly !== 'undefined' && WebAssembly && typeof WebAssembly.instantiate === 'function') return WebAssembly;
  return null;
}

function buildLoaderOptions(options, host, profile, bytes) {
  const loader = { profile };
  if (host) loader.host = host;
  if (bytes !== undefined) loader.bytes = bytes;
  for (const key of ['hostKind', 'byteHost', 'mode', 'imports', 'readBytes', 'fetch', 'allowByteFallback']) {
    if (options[key] !== undefined) loader[key] = options[key];
  }
  if (options.coreBrWasmPath !== undefined && options.coreBrWasmPath !== null) {
    loader.brPackagePath = options.coreBrWasmPath;
  }
  return loader;
}

function validatePrewarmOptions(options) {
  if (options.coreWasmPath !== undefined && (typeof options.coreWasmPath !== 'string' || options.coreWasmPath.length === 0)) {
    throw optionError(`options.coreWasmPath must be a non-empty string, got ${describeValue(options.coreWasmPath)}`);
  }
  if (options.coreBrWasmPath !== undefined && (typeof options.coreBrWasmPath !== 'string' || options.coreBrWasmPath.length === 0)) {
    throw optionError(`options.coreBrWasmPath must be a non-empty string, got ${describeValue(options.coreBrWasmPath)}`);
  }
  if (options.coreWasmBytes !== undefined
    && !(options.coreWasmBytes instanceof ArrayBuffer)
    && !ArrayBuffer.isView(options.coreWasmBytes)
    && !(typeof SharedArrayBuffer !== 'undefined' && options.coreWasmBytes instanceof SharedArrayBuffer)) {
    throw optionError(`options.coreWasmBytes must be an ArrayBuffer or ArrayBufferView, got ${describeValue(options.coreWasmBytes)}`);
  }
  if (options.log !== undefined && typeof options.log !== 'function') throw optionError('options.log must be a function');
  if (options.moduleLoadStartMs !== undefined && (typeof options.moduleLoadStartMs !== 'number' || !Number.isFinite(options.moduleLoadStartMs))) {
    throw optionError(`options.moduleLoadStartMs must be a finite number, got ${describeValue(options.moduleLoadStartMs)}`);
  }
  if (options.instantiate !== undefined && typeof options.instantiate !== 'function') {
    throw optionError('options.instantiate must be a function');
  }
}

function readCoreWasmBytesForPrewarm(options, pkgPath) {
  if (typeof pkgPath !== 'string' || !/\.wasm$/i.test(pkgPath)) return null;
  const wxHost = options.wx !== undefined && options.wx !== null
    ? options.wx
    : (typeof wx !== 'undefined' && wx ? wx : null);
  if (!wxHost || typeof wxHost.getFileSystemManager !== 'function') return null;
  let fs;
  try {
    fs = wxHost.getFileSystemManager();
  } catch {
    return null;
  }
  if (!fs || typeof fs.readFileSync !== 'function') return null;
  let raw;
  try {
    raw = fs.readFileSync(pkgPath);
  } catch {
    return null;
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

function buildFailureError(failure, timings, clockSource) {
  const logLine = formatFailureLogLine(failure, timings, clockSource);
  const cause = failure.cause;
  const causeCode = cause && typeof cause === 'object' && typeof (cause.code || cause.errCode) === 'string'
    ? (cause.code || cause.errCode)
    : null;
  return new WxEngineBootError(
    `boot prewarm failed at stage "${failure.stage}" (${failure.code}): ${failure.message}`,
    failure.code,
    {
      stage: failure.stage,
      logLine,
      timingsMs: Object.freeze({ ...timings }),
      causeCode: causeCode || undefined,
      cause: cause || undefined,
    },
  );
}

export function createWxAuditEngineBoot(options = {}) {
  if (!isPlainOptions(options)) {
    throw new TypeError('createWxAuditEngineBoot: options must be a plain object');
  }
  const clock = resolveClock(options.clock);
  validatePrewarmOptions(options);
  // Default loader: single unified core via loadWxCoreWasm (plain .wasm first,
  // `.wasm.br` twin fallback, strict audit-core ABI v3 profile (173 required) + ABI probe). An
  // injected options.instantiate keeps the (packagePath, loaderOptions) shape.
  const defaultInstantiate = (packagePath, loaderOptions) => loadWxCoreWasm({ ...loaderOptions, packagePath });
  const instantiate = options.instantiate === undefined ? defaultInstantiate : options.instantiate;
  const logFn = options.log !== undefined
    ? options.log
    : (typeof console !== 'undefined' && console && typeof console.log === 'function' ? console.log.bind(console) : null);
  let moduleLoadStartMs;
  if (options.moduleLoadStartMs !== undefined) {
    moduleLoadStartMs = options.moduleLoadStartMs;
  } else {
    try {
      moduleLoadStartMs = readClockValue(clock);
    } catch (e) {
      throw new WxEngineBootError(`bootWxAuditEngine: ${e.message}`, e.code, {
        stage: BOOT_PREWARM_STAGES.CLOCK,
        causeCode: e.cause && (e.cause.code || e.cause.errCode) || undefined,
        cause: e.cause || undefined,
      });
    }
  }
  const host = resolvePrewarmHost(options);
  const config = Object.freeze({
    clock,
    log: logFn,
    moduleLoadStartMs,
    instantiate,
    host,
  });

  async function boot() {
    const timings = { moduleLoadMs: null, wasmCoreMs: null };
    try {
      const bootStart = readClockValue(config.clock);
      const moduleLoadRaw = bootStart - config.moduleLoadStartMs;
      if (typeof moduleLoadRaw !== 'number' || !Number.isFinite(moduleLoadRaw) || moduleLoadRaw < 0) {
        throw new BootFailure(
          BOOT_PREWARM_STAGES.CLOCK,
          WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID,
          null,
          `moduleLoadMs must be finite and >= 0 (moduleLoadStartMs=${describeValue(config.moduleLoadStartMs)}, bootStart=${describeValue(bootStart)})`,
        );
      }
      timings.moduleLoadMs = roundMs(moduleLoadRaw);

      const pkgPath = options.coreWasmPath !== undefined
        ? options.coreWasmPath
        : BOOT_PREWARM_WASM_PATHS.core;
      const loaderOptions = buildLoaderOptions(options, config.host, 'audit-core', options.coreWasmBytes);
      let stageResult;
      try {
        stageResult = await config.instantiate(pkgPath, loaderOptions);
      } catch (e) {
        if (e instanceof BootFailure) throw e;
        throw new BootFailure(BOOT_PREWARM_STAGES.WASM_CORE, WX_ENGINE_BOOT_ERROR_CODES.WASM_CORE_FAILED, e, errorMessage(e));
      }
      if (!stageResult || typeof stageResult !== 'object') {
        throw new BootFailure(BOOT_PREWARM_STAGES.WASM_CORE, WX_ENGINE_BOOT_ERROR_CODES.WASM_CORE_FAILED, null, `instantiate returned ${describeValue(stageResult)} for ${pkgPath}`);
      }
      let exportsObj = stageResult.exports || (stageResult.instance && stageResult.instance.exports) || null;
      if (!exportsObj || typeof exportsObj !== 'object' || Array.isArray(exportsObj)) {
        throw new BootFailure(BOOT_PREWARM_STAGES.WASM_CORE, WX_ENGINE_BOOT_ERROR_CODES.WASM_CORE_FAILED, null, `prewarm instantiate returned no exports object (${pkgPath})`);
      }
      // Fail-closed re-validation even for injected instantiate functions:
      // strict ABI 5 audit-core profile + ABI version/capability probe.
      try {
        exportsObj = validateWasmExports(exportsObj, { profile: WX_WASM_CORE_PROFILE });
        verifyCoreWasmAbi(exportsObj, pkgPath);
      } catch (e) {
        throw new BootFailure(BOOT_PREWARM_STAGES.WASM_CORE, WX_ENGINE_BOOT_ERROR_CODES.WASM_CORE_FAILED, e, errorMessage(e));
      }
      // M274: compile the unified core wasm ONCE during engine prewarm so each
      // game boot can instantiate a fresh WebAssembly.Instance (independent
      // linear memory) from the shared compiled module without recompiling.
      // Sources, in order: host-supplied compiled WebAssembly.Module (validated
      // statically against the audit-core profile), explicit coreWasmBytes, or
      // the canonical packaged wasm read once via wx.getFileSystemManager()
      // (the real wx runtime path). Any module published here must match the
      // audit-core ABI 5 export surface; mismatches fail closed.
      let coreWasmModule = null;
      const hostModule = stageResult.module;
      if (hostModule !== undefined && hostModule !== null
        && typeof WebAssembly !== 'undefined' && typeof WebAssembly.Module === 'function'
        && hostModule instanceof WebAssembly.Module) {
        try {
          coreWasmModule = validateWxCoreWasmModule(hostModule, pkgPath);
        } catch (e) {
          throw new BootFailure(BOOT_PREWARM_STAGES.WASM_CORE, WX_ENGINE_BOOT_ERROR_CODES.WASM_CORE_FAILED, e, errorMessage(e));
        }
      } else {
        let compileBytes = options.coreWasmBytes;
        if (compileBytes === undefined) compileBytes = readCoreWasmBytesForPrewarm(options, pkgPath);
        if (compileBytes !== undefined && compileBytes !== null) {
          try {
            coreWasmModule = validateWxCoreWasmModule(
              await compileWxCoreWasmModule({ bytes: compileBytes }),
              pkgPath,
            );
          } catch (e) {
            // Explicit bytes are a caller contract: fail closed. Best-effort
            // packaged-byte compile falls back to per-boot loadWxCoreWasm.
            if (options.coreWasmBytes !== undefined) {
              throw new BootFailure(BOOT_PREWARM_STAGES.WASM_CORE, WX_ENGINE_BOOT_ERROR_CODES.WASM_CORE_FAILED, e, errorMessage(e));
            }
            coreWasmModule = null;
          }
        }
      }
      const afterAll = readClockValue(config.clock);
      timings.wasmCoreMs = elapsedMs('wasmCoreMs', bootStart, afterAll);
      const bootPrewarmMs = elapsedMs('bootPrewarmMs', bootStart, afterAll);
      const exportCount = Object.keys(exportsObj).length;
      const resolvedPath = typeof stageResult.path === 'string'
        ? stageResult.path
        : (typeof stageResult.corePath === 'string' ? stageResult.corePath : pkgPath);
      const meta = {
        logicalName: 'core',
        profile: WX_WASM_CORE_PROFILE,
        path: resolvedPath,
        requestedPath: pkgPath,
        hostKind: typeof stageResult.hostKind === 'string' ? stageResult.hostKind : null,
        hostSource: typeof stageResult.hostSource === 'string' ? stageResult.hostSource : null,
        mode: typeof stageResult.mode === 'string' ? stageResult.mode : null,
        usedByteFallback: stageResult.usedByteFallback === true,
        usedBrFallback: stageResult.coreBrFallback === true || stageResult.usedBrFallback === true,
        attemptedPaths: Array.isArray(stageResult.attemptedPaths)
          ? stageResult.attemptedPaths.slice()
          : (Array.isArray(stageResult.core && stageResult.core.attemptedPaths) ? stageResult.core.attemptedPaths.slice() : [pkgPath]),
        exportCount,
        expectedExportCount: WASM_EXPORT_PROFILES[WX_WASM_CORE_PROFILE].expectedExportCount,
      };

      const timingsMs = Object.freeze({ ...timings });
      const logLine = formatSuccessLogLine({
        bootPrewarmMs,
        wasmCoreMs: timingsMs.wasmCoreMs,
        moduleLoadMs: timingsMs.moduleLoadMs,
        clock: config.clock.source,
      });
      emitLog(config.log, logLine);
      const boundary = BOOT_PREWARM_BOUNDARY;
      return {
        ok: true,
        schemaVersion: WX_ENGINE_BOOT_SCHEMA_VERSION,
        evidenceLayer: WX_ENGINE_BOOT_EVIDENCE_LAYER,
        bootPrewarmMs,
        wasmCoreMs: timingsMs.wasmCoreMs,
        moduleLoadMs: timingsMs.moduleLoadMs,
        timingsMs,
        clock: config.clock.source,
        logLine,
        core: meta,
        coreExports: exportsObj,
        coreWasmModule,
        boundary,
      };
    } catch (e) {
      const failure = e instanceof BootFailure
        ? e
        : new BootFailure(BOOT_PREWARM_STAGES.BOOT, WX_ENGINE_BOOT_ERROR_CODES.BOOT_FAILED, e, errorMessage(e));
      const error = buildFailureError(failure, timings, config.clock.source);
      emitLog(config.log, error.logLine);
      throw error;
    }
  }

  return Object.freeze({
    schemaVersion: WX_ENGINE_BOOT_SCHEMA_VERSION,
    evidenceLayer: WX_ENGINE_BOOT_EVIDENCE_LAYER,
    clockSource: clock.source,
    moduleLoadStartMs,
    boot,
  });
}

export async function bootWxAuditEngine(options = {}) {
  return createWxAuditEngineBoot(options).boot();
}
