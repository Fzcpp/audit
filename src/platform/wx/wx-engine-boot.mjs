// audit 自有 wx 引擎 boot 预热模块（纯 JS，零 node: 导入，browser-safe/Node 双运行）。
//
// 证据层级声明：L1-static-host-shim——Node/假宿主单测只证明契约自洽，不等于微信
// 开发者工具模拟器（L3）或真机 JSVM（L4）结论（docs/07 §8.2 分层铁律）。
//
// 口径（docs/06-QUALITY-GATES-AND-MILESTONES.md §2.4.3 / ADR-025）：
// - 只做引擎级、零模板数据的内核编译预热：经 M424 wx-wasm-loader 顺序实例化
//   audit_layout_kernel.wasm 与 audit_font_shaper.wasm（校验 23/17 导出 profile），
//   再用空 descriptor 调 mountTree('__boot_prewarm__', { viewport }) 触发
//   audit_session_new + audit_step(FULL, 0)，校验 status 0 / boxCount 0 /
//   internedStyleCount 1 / dispose true 后 disposeAll。
// - 不接触任何模板、IR 或被测数据：不做模板布局、绘制、字形或 atlas 预热，
//   也不做实例池/缓冲预分配；bootPrewarmMs 单列披露（wasmLayoutMs、wasmFontMs、
//   kernelEmptyStepMs、moduleLoadMs），不计入每款游戏冷挂载 <=20ms 门。
// - 注入面：host/byteHost/hostKind/mode/imports/readBytes/fetch/
//   allowByteFallback/layoutBytes/fontBytes、instantiate、clock、
//   createKernelSession、loadFontShaper、log，便于 Node 单测与真实字节预热。
// - 任意阶段失败一律 fail-closed：抛 WxEngineBootError，输出 failed 行且绝不输出
//   ok，不伪造成功结果或 0 耗时。

import {
  WASM_EXPORT_PROFILES,
  cleanPackageWasmPath,
  instantiateWxWasm,
  validateWasmExports,
} from './wx-wasm-loader.mjs';
import {
  AUDIT_STATUS_OK,
  createAuditKernelSessionSync,
  validateAuditWasmExports,
} from '../../../kernel/session.mjs';
import { loadFontShaper as defaultLoadFontShaper } from '../../font-shaper-rs/index.mjs';

export const WX_ENGINE_BOOT_SCHEMA_VERSION = 'audit-wx-engine-boot/1';
export const WX_ENGINE_BOOT_EVIDENCE_LAYER = 'L1-static-host-shim';

export const BOOT_PREWARM_LOG_PREFIX = '[audit-wx-engine]';
export const BOOT_PREWARM_TREE_KEY = '__boot_prewarm__';
export const BOOT_PREWARM_VIEWPORT = Object.freeze({ width: 390, height: 844, dpr: 2 });
export const BOOT_PREWARM_WASM_PATHS = Object.freeze({
  layout: 'audit_layout_kernel.wasm',
  font: 'audit_font_shaper.wasm',
});

export const BOOT_PREWARM_EXPECTED_EXPORTS = Object.freeze({
  layout: WASM_EXPORT_PROFILES['audit-layout-kernel'].expectedExportCount,
  font: WASM_EXPORT_PROFILES['audit-font-shaper'].expectedExportCount,
});

export const WX_ENGINE_BOOT_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_ENGINE_BOOT_INVALID_OPTIONS',
  CLOCK_INVALID: 'WX_ENGINE_BOOT_CLOCK_INVALID',
  WASM_LAYOUT_FAILED: 'WX_ENGINE_BOOT_WASM_LAYOUT_FAILED',
  WASM_FONT_FAILED: 'WX_ENGINE_BOOT_WASM_FONT_FAILED',
  KERNEL_PREWARM_FAILED: 'WX_ENGINE_BOOT_KERNEL_PREWARM_FAILED',
  BOOT_FAILED: 'WX_ENGINE_BOOT_FAILED',
});

export const BOOT_PREWARM_STAGES = Object.freeze({
  OPTIONS: 'options',
  CLOCK: 'clock',
  WASM_LAYOUT: 'wasm-layout',
  WASM_FONT: 'wasm-font',
  KERNEL_PREWARM: 'kernel-prewarm',
  BOOT: 'boot',
});

// docs/06 §2.4.3 边界披露：仅引擎级零模板预热，模板/布局/绘制/字形/atlas 均未触碰。
export const BOOT_PREWARM_BOUNDARY = Object.freeze({
  scope: 'engine-level-zero-template-prewarm',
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
  constructor(message, code, details = {}) {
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

const HOST_KINDS = Object.freeze(['wxwebassembly', 'webassembly', 'injected']);
const LOADER_MODES = Object.freeze(['auto', 'wx-path', 'bytes']);

class BootFailure {
  constructor(stage, code, cause, message) {
    this.stage = stage;
    this.code = code;
    this.cause = cause || null;
    this.message = message || errorMessage(cause);
  }
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || ArrayBuffer.isView(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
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

function formatDetailValue(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'undefined' || typeof v === 'bigint') return String(v);
  return Object.prototype.toString.call(v);
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000;
}

function sanitizeLogMessage(message) {
  return String(message).replace(/\s+/g, ' ').trim().slice(0, 400);
}

function formatTiming(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(roundMs(value)) : 'null';
}

function optionError(message, cause) {
  return new WxEngineBootError(
    `bootAuditEngine: ${message}`,
    WX_ENGINE_BOOT_ERROR_CODES.INVALID_OPTIONS,
    { stage: BOOT_PREWARM_STAGES.OPTIONS, cause: cause || undefined },
  );
}

function resolveDefaultClock() {
  if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
    return { now: () => performance.now(), source: 'performance' };
  }
  return { now: () => Date.now(), source: 'date' };
}

function resolveClock(clockOption) {
  if (clockOption === undefined) return resolveDefaultClock();
  if (typeof clockOption === 'function') return { now: clockOption, source: 'injected' };
  if (isPlainObject(clockOption) && typeof clockOption.now === 'function') {
    const source = clockOption.source === undefined ? 'injected' : clockOption.source;
    if (typeof source !== 'string' || source.length === 0) {
      throw optionError('options.clock.source must be a non-empty string when provided');
    }
    return { now: clockOption.now, source };
  }
  throw optionError('options.clock must be a function or a plain object exposing now(): number');
}

function readClockValue(clock) {
  let value;
  try {
    value = clock.now();
  } catch (e) {
    throw new BootFailure(BOOT_PREWARM_STAGES.CLOCK, WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, e, `clock.now() threw: ${errorMessage(e)}`);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BootFailure(
      BOOT_PREWARM_STAGES.CLOCK,
      WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID,
      null,
      `clock.now() must return a finite number, got ${describeValue(value)}`,
    );
  }
  return value;
}

function elapsedMs(label, start, end) {
  const delta = end - start;
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta < 0) {
    throw new BootFailure(
      BOOT_PREWARM_STAGES.CLOCK,
      WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID,
      null,
      `${label} must be finite and >= 0 (clock moved backwards or is non-monotonic; got ${describeValue(delta)})`,
    );
  }
  return roundMs(delta);
}

function validateViewport(raw) {
  if (raw === undefined) return { ...BOOT_PREWARM_VIEWPORT };
  if (!isPlainObject(raw)) throw optionError('options.viewport must be a plain object');
  const width = raw.width === undefined ? BOOT_PREWARM_VIEWPORT.width : raw.width;
  const height = raw.height === undefined ? BOOT_PREWARM_VIEWPORT.height : raw.height;
  const dpr = raw.dpr === undefined ? BOOT_PREWARM_VIEWPORT.dpr : raw.dpr;
  for (const [name, value] of [['width', width], ['height', height], ['dpr', dpr]]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw optionError(`options.viewport.${name} must be a positive finite number, got ${describeValue(value)}`);
    }
  }
  return { width, height, dpr };
}

function validateLoaderOptionTypes(options) {
  if (options.host !== undefined) {
    if (!options.host || (typeof options.host !== 'object' && typeof options.host !== 'function')
      || typeof options.host.instantiate !== 'function') {
      throw optionError('options.host must expose instantiate()');
    }
  }
  if (options.byteHost !== undefined) {
    if (!options.byteHost || (typeof options.byteHost !== 'object' && typeof options.byteHost !== 'function')
      || typeof options.byteHost.instantiate !== 'function') {
      throw optionError('options.byteHost must expose instantiate()');
    }
  }
  if (options.hostKind !== undefined) {
    if (typeof options.hostKind !== 'string' || !HOST_KINDS.includes(options.hostKind)) {
      throw optionError(`options.hostKind must be one of ${HOST_KINDS.join(', ')}, got ${describeValue(options.hostKind)}`);
    }
    if (options.host === undefined) throw optionError('options.hostKind requires an explicit options.host');
  }
  if (options.mode !== undefined) {
    if (typeof options.mode !== 'string' || !LOADER_MODES.includes(options.mode)) {
      throw optionError(`options.mode must be one of ${LOADER_MODES.join(', ')}, got ${describeValue(options.mode)}`);
    }
  }
  if (options.imports !== undefined && !isPlainObject(options.imports)) {
    throw optionError('options.imports must be a plain object');
  }
  for (const fnName of ['readBytes', 'fetch']) {
    if (options[fnName] !== undefined && typeof options[fnName] !== 'function') {
      throw optionError(`options.${fnName} must be a function`);
    }
  }
  if (options.allowByteFallback !== undefined && typeof options.allowByteFallback !== 'boolean') {
    throw optionError('options.allowByteFallback must be a boolean');
  }
  for (const bytesName of ['layoutBytes', 'fontBytes']) {
    if (options[bytesName] !== undefined && !isByteSource(options[bytesName])) {
      throw optionError(`options.${bytesName} must be an ArrayBuffer or ArrayBufferView, got ${describeValue(options[bytesName])}`);
    }
  }
}

function buildLoaderOptions(config, kind, profile) {
  const opts = { profile };
  for (const key of ['host', 'hostKind', 'byteHost', 'mode', 'imports', 'readBytes', 'fetch', 'allowByteFallback']) {
    if (config.loader[key] !== undefined) opts[key] = config.loader[key];
  }
  const bytes = kind === 'layout' ? config.layoutBytes : config.fontBytes;
  if (bytes !== undefined) opts.bytes = bytes;
  return opts;
}

function describeWasmLoad(rawResult, exportsObj, profile, requestedPath) {
  const profileInfo = WASM_EXPORT_PROFILES[profile];
  const exportNames = Object.keys(exportsObj);
  const raw = isPlainObject(rawResult) ? rawResult : {};
  return Object.freeze({
    path: typeof raw.path === 'string' ? raw.path : requestedPath,
    profile,
    expectedExportCount: profileInfo.expectedExportCount,
    requiredExportCount: profileInfo.requiredExports.length,
    exportCount: exportNames.length,
    exportNames: Object.freeze(exportNames),
    mode: typeof raw.mode === 'string' ? raw.mode : 'injected',
    usedByteFallback: raw.usedByteFallback === true,
    hostKind: typeof raw.hostKind === 'string' ? raw.hostKind : null,
    hostSource: typeof raw.hostSource === 'string' ? raw.hostSource : null,
    fallbackReason: raw.fallbackReason === undefined ? null : raw.fallbackReason,
  });
}

async function loadLayoutWasm(config) {
  const profile = 'audit-layout-kernel';
  const cleanPath = cleanPackageWasmPath(config.layoutWasmPath);
  const raw = await config.instantiate(cleanPath, buildLoaderOptions(config, 'layout', profile));
  const exportsObj = validateWasmExports(raw, { profile });
  validateAuditWasmExports(exportsObj);
  return {
    exports: exportsObj,
    instance: raw && raw.instance ? raw.instance : null,
    meta: describeWasmLoad(raw, exportsObj, profile, cleanPath),
  };
}

async function loadFontWasm(config) {
  const profile = 'audit-font-shaper';
  const cleanPath = cleanPackageWasmPath(config.fontWasmPath);
  const raw = await config.instantiate(cleanPath, buildLoaderOptions(config, 'font', profile));
  const exportsObj = validateWasmExports(raw, { profile });
  let shaper;
  try {
    shaper = await config.loadFontShaper(exportsObj);
  } catch (e) {
    throw new BootFailure(BOOT_PREWARM_STAGES.WASM_FONT, WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, e, `loadFontShaper failed: ${errorMessage(e)}`);
  }
  if (!shaper || (typeof shaper !== 'object' && typeof shaper !== 'function')) {
    throw new BootFailure(BOOT_PREWARM_STAGES.WASM_FONT, WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, null, 'loadFontShaper must resolve to a shaper object');
  }
  return {
    exports: exportsObj,
    shaper,
    instance: raw && raw.instance ? raw.instance : null,
    meta: describeWasmLoad(raw, exportsObj, profile, cleanPath),
  };
}

function runKernelEmptyPrewarm(config, layoutExports) {
  const fail = (message, cause) => new BootFailure(
    BOOT_PREWARM_STAGES.KERNEL_PREWARM,
    WX_ENGINE_BOOT_ERROR_CODES.KERNEL_PREWARM_FAILED,
    cause || null,
    message,
  );
  let session;
  try {
    session = config.createKernelSession(layoutExports, config.kernelSessionOptions);
  } catch (e) {
    throw fail(`createKernelSession failed: ${errorMessage(e)}`, e);
  }
  if (!session || typeof session !== 'object') throw fail('createKernelSession must return a session object');
  for (const method of ['mountTree', 'sessionInfo', 'dispose', 'disposeAll']) {
    if (typeof session[method] !== 'function') throw fail(`kernel session is missing ${method}()`);
  }
  const descriptor = { viewport: { ...config.viewport } };
  try {
    let mountResult;
    try {
      mountResult = session.mountTree(BOOT_PREWARM_TREE_KEY, descriptor);
    } catch (e) {
      throw fail(`mountTree('${BOOT_PREWARM_TREE_KEY}') threw: ${errorMessage(e)}`, e);
    }
    if (!mountResult || typeof mountResult !== 'object') throw fail('mountTree result must be an object');
    if (mountResult.status !== AUDIT_STATUS_OK) {
      throw fail(`mountTree empty prewarm returned status=${formatDetailValue(mountResult.status)} (expected ${AUDIT_STATUS_OK})`);
    }
    if (mountResult.boxCount !== 0) {
      throw fail(`mountTree empty prewarm returned boxCount=${formatDetailValue(mountResult.boxCount)} (expected 0)`);
    }
    if (mountResult.needsFull !== false) {
      throw fail(`mountTree empty prewarm returned needsFull=${formatDetailValue(mountResult.needsFull)} (expected false)`);
    }
    const info = session.sessionInfo(BOOT_PREWARM_TREE_KEY);
    if (!info || typeof info !== 'object') throw fail('sessionInfo returned no tree info after empty prewarm mount');
    if (info.internedStyleCount !== 1) {
      throw fail(`internedStyleCount=${formatDetailValue(info.internedStyleCount)} (expected 1 empty style)`);
    }
    let disposeResult;
    try {
      disposeResult = session.dispose(BOOT_PREWARM_TREE_KEY);
    } catch (e) {
      throw fail(`dispose('${BOOT_PREWARM_TREE_KEY}') threw: ${errorMessage(e)}`, e);
    }
    if (disposeResult !== true) {
      throw fail(`dispose('${BOOT_PREWARM_TREE_KEY}') returned ${formatDetailValue(disposeResult)} (expected true)`);
    }
    const infoAfterDispose = session.sessionInfo(BOOT_PREWARM_TREE_KEY);
    if (infoAfterDispose !== null) {
      throw fail(`sessionInfo after dispose must be null, got ${formatDetailValue(infoAfterDispose)}`);
    }
    try {
      session.disposeAll();
    } catch (e) {
      throw fail(`disposeAll() threw: ${errorMessage(e)}`, e);
    }
    const stats = session.stats;
    if (!stats || typeof stats !== 'object') throw fail('kernel session stats missing after disposeAll');
    if (stats.fullCount !== 1) {
      throw fail(`stats.fullCount=${formatDetailValue(stats.fullCount)} (expected 1 empty FULL step)`);
    }
    if (stats.sessionFreeCount !== 1) {
      throw fail(`stats.sessionFreeCount=${formatDetailValue(stats.sessionFreeCount)} (expected 1 freed session)`);
    }
    return {
      treeKey: BOOT_PREWARM_TREE_KEY,
      viewport: Object.freeze({ ...config.viewport }),
      descriptorNodeCount: 0,
      status: AUDIT_STATUS_OK,
      boxCount: 0,
      needsFull: false,
      internedStyleCount: info.internedStyleCount,
      disposeResult: true,
      fullCount: stats.fullCount,
      sessionFreeCount: stats.sessionFreeCount,
    };
  } catch (e) {
    try { session.dispose(BOOT_PREWARM_TREE_KEY); } catch { /* cleanup best-effort */ }
    try { session.disposeAll(); } catch { /* cleanup best-effort */ }
    if (e instanceof BootFailure) throw e;
    throw fail(`kernel prewarm failed: ${errorMessage(e)}`, e);
  }
}

function formatSuccessLogLine(values) {
  return `${BOOT_PREWARM_LOG_PREFIX} boot prewarm ok`
    + ` bootPrewarmMs=${formatTiming(values.bootPrewarmMs)}`
    + ` wasmLayoutMs=${formatTiming(values.wasmLayoutMs)}`
    + ` wasmFontMs=${formatTiming(values.wasmFontMs)}`
    + ` kernelEmptyStepMs=${formatTiming(values.kernelEmptyStepMs)}`
    + ` moduleLoadMs=${formatTiming(values.moduleLoadMs)}`
    + ` clock=${values.clock}`;
}

function formatFailureLogLine(failure, timings, clockSource) {
  return `${BOOT_PREWARM_LOG_PREFIX} boot prewarm failed`
    + ` stage=${failure.stage}`
    + ` code=${failure.code}`
    + ' bootPrewarmMs=null'
    + ` wasmLayoutMs=${formatTiming(timings.wasmLayoutMs)}`
    + ` wasmFontMs=${formatTiming(timings.wasmFontMs)}`
    + ` kernelEmptyStepMs=${formatTiming(timings.kernelEmptyStepMs)}`
    + ` moduleLoadMs=${formatTiming(timings.moduleLoadMs)}`
    + ` clock=${clockSource}`
    + ` message=${sanitizeLogMessage(failure.message)}`;
}

function emitLog(logFn, line) {
  if (typeof logFn !== 'function') return;
  try {
    logFn(line);
  } catch {
    /* 日志失败绝不掩盖 boot 结果或原始错误 */
  }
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

// 构造可复用的 boot 控制器：创建时记录 moduleLoadStartMs（或由调用方显式注入，
// 用于从 shared/audit-engine.js 载入前内联脚本起点计时），boot() 执行一次完整
// 引擎级零模板预热。bootAuditEngine(options) 等价于 createWxEngineBoot(options).boot()。
export function createWxEngineBoot(options = {}) {
  if (!isPlainObject(options)) throw optionError('options must be a plain object');
  const clock = resolveClock(options.clock);
  if (options.layoutWasmPath !== undefined && (typeof options.layoutWasmPath !== 'string' || options.layoutWasmPath.length === 0)) {
    throw optionError(`options.layoutWasmPath must be a non-empty string, got ${describeValue(options.layoutWasmPath)}`);
  }
  if (options.fontWasmPath !== undefined && (typeof options.fontWasmPath !== 'string' || options.fontWasmPath.length === 0)) {
    throw optionError(`options.fontWasmPath must be a non-empty string, got ${describeValue(options.fontWasmPath)}`);
  }
  validateLoaderOptionTypes(options);
  const instantiate = options.instantiate === undefined ? instantiateWxWasm : options.instantiate;
  if (typeof instantiate !== 'function') throw optionError('options.instantiate must be a function');
  const createKernelSession = options.createKernelSession === undefined
    ? (layoutExports, kernelOptions) => createAuditKernelSessionSync(layoutExports, kernelOptions)
    : options.createKernelSession;
  if (typeof createKernelSession !== 'function') throw optionError('options.createKernelSession must be a function');
  const loadFontShaper = options.loadFontShaper === undefined ? defaultLoadFontShaper : options.loadFontShaper;
  if (typeof loadFontShaper !== 'function') throw optionError('options.loadFontShaper must be a function');
  if (options.log !== undefined && typeof options.log !== 'function') throw optionError('options.log must be a function');
  if (options.kernelSessionOptions !== undefined && !isPlainObject(options.kernelSessionOptions)) {
    throw optionError('options.kernelSessionOptions must be a plain object');
  }
  const viewport = validateViewport(options.viewport);
  if (options.moduleLoadStartMs !== undefined && (typeof options.moduleLoadStartMs !== 'number' || !Number.isFinite(options.moduleLoadStartMs))) {
    throw optionError(`options.moduleLoadStartMs must be a finite number, got ${describeValue(options.moduleLoadStartMs)}`);
  }
  let moduleLoadStartMs;
  if (options.moduleLoadStartMs !== undefined) {
    moduleLoadStartMs = options.moduleLoadStartMs;
  } else {
    try {
      moduleLoadStartMs = readClockValue(clock);
    } catch (e) {
      if (e instanceof BootFailure) {
        throw new WxEngineBootError(`bootAuditEngine: ${e.message}`, e.code, {
          stage: BOOT_PREWARM_STAGES.CLOCK,
          causeCode: e.cause && (e.cause.code || e.cause.errCode) || undefined,
          cause: e.cause || undefined,
        });
      }
      throw e;
    }
  }
  const logFn = options.log !== undefined
    ? options.log
    : (typeof console !== 'undefined' && console && typeof console.log === 'function' ? console.log.bind(console) : null);

  const config = Object.freeze({
    clock,
    log: logFn,
    layoutWasmPath: options.layoutWasmPath === undefined ? BOOT_PREWARM_WASM_PATHS.layout : options.layoutWasmPath,
    fontWasmPath: options.fontWasmPath === undefined ? BOOT_PREWARM_WASM_PATHS.font : options.fontWasmPath,
    viewport,
    instantiate,
    createKernelSession,
    loadFontShaper,
    kernelSessionOptions: options.kernelSessionOptions === undefined ? {} : { ...options.kernelSessionOptions },
    layoutBytes: options.layoutBytes,
    fontBytes: options.fontBytes,
    loader: Object.freeze({
      host: options.host,
      hostKind: options.hostKind,
      byteHost: options.byteHost,
      mode: options.mode,
      imports: options.imports,
      readBytes: options.readBytes,
      fetch: options.fetch,
      allowByteFallback: options.allowByteFallback,
    }),
  });

  async function boot() {
    const timings = {
      moduleLoadMs: null,
      wasmLayoutMs: null,
      wasmFontMs: null,
      kernelEmptyStepMs: null,
    };
    try {
      const bootStart = readClockValue(clock);
      const moduleLoadRaw = bootStart - moduleLoadStartMs;
      if (typeof moduleLoadRaw !== 'number' || !Number.isFinite(moduleLoadRaw) || moduleLoadRaw < 0) {
        throw new BootFailure(
          BOOT_PREWARM_STAGES.CLOCK,
          WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID,
          null,
          `moduleLoadMs must be finite and >= 0 (moduleLoadStartMs=${describeValue(moduleLoadStartMs)}, bootStart=${describeValue(bootStart)})`,
        );
      }
      timings.moduleLoadMs = roundMs(moduleLoadRaw);

      let layoutStage;
      try {
        layoutStage = await loadLayoutWasm(config);
      } catch (e) {
        if (e instanceof BootFailure) throw e;
        throw new BootFailure(BOOT_PREWARM_STAGES.WASM_LAYOUT, WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, e, errorMessage(e));
      }
      const afterLayout = readClockValue(clock);
      timings.wasmLayoutMs = elapsedMs('wasmLayoutMs', bootStart, afterLayout);

      let fontStage;
      try {
        fontStage = await loadFontWasm(config);
      } catch (e) {
        if (e instanceof BootFailure) throw e;
        throw new BootFailure(BOOT_PREWARM_STAGES.WASM_FONT, WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, e, errorMessage(e));
      }
      const afterFont = readClockValue(clock);
      timings.wasmFontMs = elapsedMs('wasmFontMs', afterLayout, afterFont);

      let prewarmStage;
      try {
        prewarmStage = runKernelEmptyPrewarm(config, layoutStage.exports);
      } catch (e) {
        if (e instanceof BootFailure) throw e;
        throw new BootFailure(BOOT_PREWARM_STAGES.KERNEL_PREWARM, WX_ENGINE_BOOT_ERROR_CODES.KERNEL_PREWARM_FAILED, e, errorMessage(e));
      }
      const afterKernel = readClockValue(clock);
      timings.kernelEmptyStepMs = elapsedMs('kernelEmptyStepMs', afterFont, afterKernel);
      const bootPrewarmMs = elapsedMs('bootPrewarmMs', bootStart, afterKernel);

      const timingsMs = Object.freeze({ ...timings });
      const logLine = formatSuccessLogLine({
        bootPrewarmMs,
        wasmLayoutMs: timingsMs.wasmLayoutMs,
        wasmFontMs: timingsMs.wasmFontMs,
        kernelEmptyStepMs: timingsMs.kernelEmptyStepMs,
        moduleLoadMs: timingsMs.moduleLoadMs,
        clock: clock.source,
      });
      emitLog(logFn, logLine);

      const prewarm = Object.freeze({
        ...prewarmStage,
        templatesCompiled: 0,
      });
      const boundary = BOOT_PREWARM_BOUNDARY;
      const metrics = Object.freeze({
        bootPrewarmMs,
        wasmLayoutMs: timingsMs.wasmLayoutMs,
        wasmFontMs: timingsMs.wasmFontMs,
        kernelEmptyStepMs: timingsMs.kernelEmptyStepMs,
        moduleLoadMs: timingsMs.moduleLoadMs,
        clock: clock.source,
        layoutExportCount: layoutStage.meta.exportCount,
        fontExportCount: fontStage.meta.exportCount,
        kernelFullSteps: prewarm.fullCount,
        kernelBoxCount: prewarm.boxCount,
        kernelSessionFreed: prewarm.disposeResult && prewarm.sessionFreeCount === 1,
        templateDataTouched: boundary.templateDataTouched,
        includedIn20msGate: boundary.includedIn20msGate,
        countedInColdMountSyncMs: boundary.countedInColdMountSyncMs,
      });
      return {
        ok: true,
        schemaVersion: WX_ENGINE_BOOT_SCHEMA_VERSION,
        evidenceLayer: WX_ENGINE_BOOT_EVIDENCE_LAYER,
        bootPrewarmMs,
        wasmLayoutMs: timingsMs.wasmLayoutMs,
        wasmFontMs: timingsMs.wasmFontMs,
        kernelEmptyStepMs: timingsMs.kernelEmptyStepMs,
        moduleLoadMs: timingsMs.moduleLoadMs,
        timingsMs,
        clock: clock.source,
        logLine,
        layout: layoutStage.meta,
        font: fontStage.meta,
        prewarm,
        boundary,
        metrics,
        layoutExports: layoutStage.exports,
        layoutInstance: layoutStage.instance,
        fontExports: fontStage.exports,
        fontInstance: fontStage.instance,
        fontShaper: fontStage.shaper,
      };
    } catch (e) {
      const failure = e instanceof BootFailure
        ? e
        : new BootFailure(BOOT_PREWARM_STAGES.BOOT, WX_ENGINE_BOOT_ERROR_CODES.BOOT_FAILED, e, errorMessage(e));
      const error = buildFailureError(failure, timings, clock.source);
      emitLog(logFn, error.logLine);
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

export async function bootAuditEngine(options = {}) {
  const controller = createWxEngineBoot(options);
  return controller.boot();
}
