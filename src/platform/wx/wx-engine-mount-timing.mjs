// audit wx 引擎「每款分包游戏 mount 计时与结构化日志」（纯 JS，零 node: 导入，
// 不启模拟器/浏览器、不占锁、不触碰其他 wx 模块）。
//
// 证据层级声明：L1-static-host-shim——本模块只在注入 clock/log/renderer 的纯 Node
// （L1-mock）环境验证计时、字段归一化、fail-closed 与日志格式契约；L1 通过不等于
// 微信开发者工具模拟器（L3）或真机 JSVM（L4）结论（docs/07 §8.2）。M423
// integration-plan T4 的消费方（引擎 mountGame）负责把真实 normalize/
// templateCompile/kernelMount/fontOpen 工作包进 timer.stage 与 timer.setMetric；
// M450 起可选 renderer（M442 wx-mount-renderer 或等价对象）接到第一帧渲染计时，
// 本模块仍不读取包/不实例化 wasm/不创建 canvas/GL。
//
// 契约要点（M423 T4、docs/06 §2.4.3、docs/07 §3/§8）：
// - clock 可注入（函数或 { now() } 对象；未提供时 performance.now → Date.now 降级）。
//   读数非有限数字、负值、抛错或回退（非单调）一律 fail-closed。
// - syncMs 为整次同步 mount（t0 到 mount 返回）的 clock 差值；分项 normalizeMs、
//   templateCompileMs、templatesCompiled、templatesReused、kernelMountMs、
//   auditStepCount、fontOpenMs、boxes、templateCacheKey 仅在调用方实际通过
//   timer.stage / timer.setMetric 提供时记录；缺失字段保持 null 并在
//   fieldStatus / unmeasuredFields 显式标 not-measured，绝不伪造 0。
// - frameMs（M450）：options.renderer 缺省（undefined/null）时恒为 null +
//   frameMsStatus='not-measured'（frameMsMeasured=false，renderer='not-wired'），
//   绝不用 0 冒充；提供 renderer（对象且暴露可调用 renderFrame）时，在 mount 返回后
//   用同一注入 clock 包住一次 renderer.renderFrame('mount-first-frame') 调用测得
//   frameMs（round6），置 frameMsStatus='measured'、frameMsMeasured=true、
//   renderer='wired'、fieldStatus.frameMs='measured'。frameMs 不计入 syncMs
//   （syncMs 仍是 t0→mount 返回的契约）。renderer 形态非法 → INVALID_OPTIONS
//   (field=renderer)；renderFrame 抛错 → MOUNT_FAILED (field=renderer)；返回
//   thenable → ASYNC_MOUNT_UNSUPPORTED；clock 读数失败/非有限/负值/回退沿用
//   CLOCK_FAILED / INVALID_CLOCK_VALUE / CLOCK_NON_MONOTONIC；任何失败路径
//   frameMs 保持 null/not-measured/not-wired。frameMs/frameMsHook 覆盖键仍按
//   未知选项 INVALID_OPTIONS 拒绝，timer.setMetric 也不接受 frameMs（防伪造）。
// - 增量编译：仅当宿主提供 compileTrace hook 时记录 wasmCompileTrace
//   { compiledFunctions, compiledBytes }（缺失子项为 null 而非 0）；
//   未提供 hook 时 wasmCompileTrace=null、wasmCompileTraceStatus='not-available'。
// - 每次 mount 仅输出一行（成功形状，字段顺序固定；有 renderer 时 frameMs 为实测
//   数值且 frameMsStatus=measured，无 renderer 时保持 frameMs=null：
//     [audit-wx-engine] mount game=<id> syncMs=<n> frameMs=3 frameMsStatus=measured ...
//     [audit-wx-engine] mount game=<id> syncMs=<n> frameMs=null frameMsStatus=not-measured ...
//   失败路径输出不同形状（不含 syncMs= / frameMs= / "ok"，绝不输出 misleading ok）：
//     [audit-wx-engine] mount failed game=<id|null> code=<CODE> stage=<stage|null> message="..."
// - 缺失/非法输入、未知选项、clock/log/mount/compileTrace/renderer 异常全部 fail-closed：
//   withMountTiming / wrapMount 不抛未控错误，返回 { ok:false, status:'failed',
//   record, error:{ code, message, stage, field }, logLine, logged, result:undefined }。
// - measured 语义：成功路径 measured=true 仅表示 syncMs 与 measuredFields 中列出的
//   分项为真实 clock/hook 读数；frameMs 仅在 renderer 提供且 renderFrame 成功时为
//   真实注入 clock 读数（frameMsStatus='measured'、frameMsMeasured=true、
//   renderer='wired'），不得把 measured=true 单独解读为 frameMs 已测。

export const WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION = 'audit-wx-engine-mount-timing/1';
export const WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER = 'L1-static-host-shim';
export const MOUNT_TIMING_LOG_PREFIX = '[audit-wx-engine]';

export const FRAME_MS_STATUS = Object.freeze({
  MEASURED: 'measured',
  NOT_MEASURED: 'not-measured',
});

export const RENDERER_STATUS = Object.freeze({
  NOT_WIRED: 'not-wired',
  WIRED: 'wired',
});

export const WASM_COMPILE_TRACE_STATUS = Object.freeze({
  NOT_AVAILABLE: 'not-available',
  MEASURED: 'measured',
});

// 固定段名 → 日志/record 字段名。timer.stage(name, fn) 只接受这 4 个段，
// 每段最多一次（重复计时 fail-closed，避免歧义/覆盖）。
export const MOUNT_TIMING_STAGES = Object.freeze([
  Object.freeze({ stage: 'normalize', field: 'normalizeMs' }),
  Object.freeze({ stage: 'templateCompile', field: 'templateCompileMs' }),
  Object.freeze({ stage: 'kernelMount', field: 'kernelMountMs' }),
  Object.freeze({ stage: 'fontOpen', field: 'fontOpenMs' }),
]);

const STAGE_FIELD_BY_NAME = Object.freeze({
  normalize: 'normalizeMs',
  templateCompile: 'templateCompileMs',
  kernelMount: 'kernelMountMs',
  fontOpen: 'fontOpenMs',
});

// 日志与 record 中可选分项的固定顺序（缺失一律 null，不补 0）。
export const MOUNT_TIMING_MS_FIELDS = Object.freeze([
  'normalizeMs',
  'templateCompileMs',
  'kernelMountMs',
  'fontOpenMs',
]);

export const MOUNT_TIMING_COUNT_FIELDS = Object.freeze([
  'templatesCompiled',
  'templatesReused',
  'auditStepCount',
  'boxes',
]);

export const MOUNT_TIMING_OPTIONAL_FIELDS = Object.freeze([
  'normalizeMs',
  'templateCompileMs',
  'templatesCompiled',
  'templatesReused',
  'kernelMountMs',
  'auditStepCount',
  'fontOpenMs',
  'boxes',
  'templateCacheKey',
  'wasmCompileTrace',
]);

const SETTABLE_METRIC_FIELDS = Object.freeze([
  ...MOUNT_TIMING_MS_FIELDS,
  ...MOUNT_TIMING_COUNT_FIELDS,
  'templateCacheKey',
]);

const ALLOWED_OPTION_KEYS = Object.freeze(['gameId', 'gen', 'clock', 'log', 'mount', 'compileTrace', 'renderer']);
const GAME_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CACHE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:#/-]{0,255}$/;
// stage 名仅当为日志安全 token 时才进入 error/record 与失败日志行；调用方传入的
// 任意非法段名（含空白/换行/`=`）一律净化为 null，避免单行日志被注入伪造 token。
const STAGE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function sanitizeStageToken(name) {
  return typeof name === 'string' && STAGE_TOKEN_RE.test(name) ? name : null;
}

export const WX_MOUNT_TIMING_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'WX_MOUNT_TIMING_INVALID_OPTIONS',
  INVALID_GAME_ID: 'WX_MOUNT_TIMING_INVALID_GAME_ID',
  INVALID_GEN: 'WX_MOUNT_TIMING_INVALID_GEN',
  INVALID_CLOCK: 'WX_MOUNT_TIMING_INVALID_CLOCK',
  CLOCK_UNAVAILABLE: 'WX_MOUNT_TIMING_CLOCK_UNAVAILABLE',
  CLOCK_FAILED: 'WX_MOUNT_TIMING_CLOCK_FAILED',
  INVALID_CLOCK_VALUE: 'WX_MOUNT_TIMING_INVALID_CLOCK_VALUE',
  CLOCK_NON_MONOTONIC: 'WX_MOUNT_TIMING_CLOCK_NON_MONOTONIC',
  INVALID_LOG: 'WX_MOUNT_TIMING_INVALID_LOG',
  LOG_UNAVAILABLE: 'WX_MOUNT_TIMING_LOG_UNAVAILABLE',
  LOG_FAILED: 'WX_MOUNT_TIMING_LOG_FAILED',
  INVALID_MOUNT: 'WX_MOUNT_TIMING_INVALID_MOUNT',
  MOUNT_FAILED: 'WX_MOUNT_TIMING_MOUNT_FAILED',
  ASYNC_MOUNT_UNSUPPORTED: 'WX_MOUNT_TIMING_ASYNC_MOUNT_UNSUPPORTED',
  INVALID_STAGE: 'WX_MOUNT_TIMING_INVALID_STAGE',
  DUPLICATE_STAGE: 'WX_MOUNT_TIMING_DUPLICATE_STAGE',
  INVALID_METRIC: 'WX_MOUNT_TIMING_INVALID_METRIC',
  UNKNOWN_METRIC: 'WX_MOUNT_TIMING_UNKNOWN_METRIC',
  DUPLICATE_METRIC: 'WX_MOUNT_TIMING_DUPLICATE_METRIC',
  INVALID_COMPILE_TRACE: 'WX_MOUNT_TIMING_INVALID_COMPILE_TRACE',
  COMPILE_TRACE_FAILED: 'WX_MOUNT_TIMING_COMPILE_TRACE_FAILED',
  INTERNAL_ERROR: 'WX_MOUNT_TIMING_INTERNAL_ERROR',
});

export class WxEngineMountTimingError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'WxEngineMountTimingError';
    this.code = code || 'WX_MOUNT_TIMING_ERROR';
    this.errCode = this.code;
    if (details && typeof details === 'object') {
      for (const key of ['stage', 'field', 'cause']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isThenable(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function';
}

// 非法段名只回显长度/类型，不回显原文：含空白、换行或 `=` 的名字若原样进 message，
// 会在失败日志行里留下可被误读为字段的 `syncMs=`/`frameMs=` 子串。
function describeStageName(name) {
  if (typeof name === 'string') {
    return STAGE_TOKEN_RE.test(name) ? JSON.stringify(name) : `string(length=${name.length})`;
  }
  return describeValue(name);
}

function describeValue(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
  if (typeof v === 'number') return `number(${String(v)})`;
  if (typeof v === 'function') return 'function';
  if (Array.isArray(v)) return 'array';
  return Object.prototype.toString.call(v);
}

function errorMessage(e) {
  return e && typeof e.message === 'string' ? e.message : String(e);
}

function round6(value) {
  const r = Math.round(value * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function formatNumber(value) {
  if (value === null) return 'null';
  if (Number.isInteger(value)) return String(value);
  let text = value.toFixed(6);
  text = text.replace(/0+$/, '').replace(/\.$/, '');
  return text === '-0' ? '0' : text;
}

function makeErrorInfo(code, message, extras = {}) {
  return {
    code,
    message,
    stage: sanitizeStageToken(extras.stage),
    field: extras.field === undefined || extras.field === null ? null : extras.field,
  };
}

function resolveLogger(logOption) {
  if (logOption !== undefined) {
    if (typeof logOption !== 'function') {
      return {
        logger: null,
        error: makeErrorInfo(
          WX_MOUNT_TIMING_ERROR_CODES.INVALID_LOG,
          `withMountTiming: options.log must be a function, got ${describeValue(logOption)}`,
          { field: 'log' },
        ),
      };
    }
    return { logger: logOption, error: null };
  }
  if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
    return { logger: (...args) => console.log(...args), error: null };
  }
  return {
    logger: null,
    error: makeErrorInfo(
      WX_MOUNT_TIMING_ERROR_CODES.LOG_UNAVAILABLE,
      'withMountTiming: no logger available (console.log is unavailable and options.log was not provided)',
      { field: 'log' },
    ),
  };
}

function resolveClock(clockOption) {
  if (clockOption === undefined) {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return { source: 'performance', now: () => performance.now() };
    }
    if (typeof Date !== 'undefined' && Date && typeof Date.now === 'function') {
      return { source: 'date', now: () => Date.now() };
    }
    throw new WxEngineMountTimingError(
      'withMountTiming: no clock available (performance.now/Date.now are unavailable and options.clock was not provided)',
      WX_MOUNT_TIMING_ERROR_CODES.CLOCK_UNAVAILABLE,
      { field: 'clock' },
    );
  }
  if (typeof clockOption === 'function') {
    return { source: 'injected', now: () => clockOption() };
  }
  if (isPlainObject(clockOption) && typeof clockOption.now === 'function') {
    return { source: 'injected', now: () => clockOption.now() };
  }
  throw new WxEngineMountTimingError(
    `withMountTiming: options.clock must be a function or an object exposing now(), got ${describeValue(clockOption)}`,
    WX_MOUNT_TIMING_ERROR_CODES.INVALID_CLOCK,
    { field: 'clock' },
  );
}

function createClockReader(clock, fail) {
  let last = null;
  return function readClock(label) {
    let value;
    try {
      value = clock.now();
    } catch (e) {
      fail(WX_MOUNT_TIMING_ERROR_CODES.CLOCK_FAILED, `clock.now() threw at ${label}: ${errorMessage(e)}`, { field: 'clock' });
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_CLOCK_VALUE,
        `clock.now() at ${label} must return a finite non-negative number, got ${describeValue(value)}`,
        { field: 'clock' },
      );
    }
    if (value < 0) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_CLOCK_VALUE,
        `clock.now() at ${label} must be non-negative, got ${value}`,
        { field: 'clock' },
      );
    }
    if (last !== null && value < last) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.CLOCK_NON_MONOTONIC,
        `clock.now() went backwards at ${label}: ${value} < ${last}`,
        { field: 'clock' },
      );
    }
    last = value;
    return value;
  };
}

function normalizeDurationMs(field, value, fail) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_METRIC,
      `${field} must be a finite non-negative number, got ${describeValue(value)}`,
      { field },
    );
  }
  if (value < 0) {
    fail(WX_MOUNT_TIMING_ERROR_CODES.INVALID_METRIC, `${field} must be non-negative, got ${value}`, { field });
  }
  const rounded = round6(value);
  if (!Number.isFinite(rounded)) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_METRIC,
      `${field} must be a finite non-negative number after rounding, got ${describeValue(value)}`,
      { field },
    );
  }
  return rounded;
}

function normalizeCountField(field, value, fail) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_METRIC,
      `${field} must be a non-negative safe integer, got ${describeValue(value)}`,
      { field },
    );
  }
  return value;
}

function normalizeCacheKeyField(value, fail) {
  if (typeof value !== 'string' || value.length === 0 || !CACHE_KEY_RE.test(value)) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_METRIC,
      `templateCacheKey must be a non-empty log-safe token matching ${CACHE_KEY_RE}, got ${describeValue(value)}`,
      { field: 'templateCacheKey' },
    );
  }
  return value;
}

function normalizeWasmCompileTrace(raw, fail) {
  if (!isPlainObject(raw)) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
      `compileTrace hook must return null/undefined or a plain object, got ${describeValue(raw)}`,
      { field: 'wasmCompileTrace' },
    );
  }
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (key !== 'compiledFunctions' && key !== 'compiledBytes') {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
        `compileTrace hook returned unknown key "${key}" (allowed: compiledFunctions, compiledBytes)`,
        { field: 'wasmCompileTrace' },
      );
    }
  }
  const hasFunctions = Object.prototype.hasOwnProperty.call(raw, 'compiledFunctions') && raw.compiledFunctions !== undefined;
  const hasBytes = Object.prototype.hasOwnProperty.call(raw, 'compiledBytes') && raw.compiledBytes !== undefined;
  if (!hasFunctions && !hasBytes) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
      'compileTrace hook object must include compiledFunctions and/or compiledBytes',
      { field: 'wasmCompileTrace' },
    );
  }
  const out = { compiledFunctions: null, compiledBytes: null };
  if (hasFunctions) {
    if (typeof raw.compiledFunctions !== 'number' || !Number.isSafeInteger(raw.compiledFunctions) || raw.compiledFunctions < 0) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
        `compileTrace compiledFunctions must be a non-negative safe integer, got ${describeValue(raw.compiledFunctions)}`,
        { field: 'wasmCompileTrace' },
      );
    }
    out.compiledFunctions = raw.compiledFunctions;
  }
  if (hasBytes) {
    if (typeof raw.compiledBytes !== 'number' || !Number.isSafeInteger(raw.compiledBytes) || raw.compiledBytes < 0) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
        `compileTrace compiledBytes must be a non-negative safe integer, got ${describeValue(raw.compiledBytes)}`,
        { field: 'wasmCompileTrace' },
      );
    }
    out.compiledBytes = raw.compiledBytes;
  }
  return Object.freeze(out);
}

function suppressThenableRejection(value) {
  try {
    if (typeof value.catch === 'function') {
      value.catch(() => {});
    } else if (typeof value.then === 'function') {
      value.then(() => {}, () => {});
    }
  } catch {
    // 忽略：仅用于阻止已判定非法的 thenable 变成未处理拒绝，不影响 fail-closed 结果。
  }
}

function resolveRenderer(rendererOption, fail) {
  if (rendererOption === undefined || rendererOption === null) return null;
  if (!isPlainObject(rendererOption)) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
      `withMountTiming: options.renderer must be an object exposing renderFrame(), got ${describeValue(rendererOption)}`,
      { field: 'renderer' },
    );
  }
  let renderFrame;
  try {
    renderFrame = rendererOption.renderFrame;
  } catch (e) {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
      `withMountTiming: reading options.renderer.renderFrame threw: ${errorMessage(e)}`,
      { field: 'renderer' },
    );
  }
  if (typeof renderFrame !== 'function') {
    fail(
      WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
      `withMountTiming: options.renderer must expose a callable renderFrame(), got ${describeValue(renderFrame)}`,
      { field: 'renderer' },
    );
  }
  return { renderer: rendererOption, renderFrame };
}

function buildFieldStatus(syncMsMeasured, measuredFields, frameMsMeasured) {
  const measured = new Set(measuredFields);
  const status = {};
  status.syncMs = syncMsMeasured ? 'measured' : 'not-measured';
  status.frameMs = frameMsMeasured ? FRAME_MS_STATUS.MEASURED : FRAME_MS_STATUS.NOT_MEASURED;
  for (const field of MOUNT_TIMING_OPTIONAL_FIELDS) {
    status[field] = measured.has(field) ? 'measured' : 'not-measured';
  }
  return status;
}

function buildBaseRecord(gameId, gen, clockSource) {
  return {
    schemaVersion: WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION,
    evidenceLayer: WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER,
    gameId,
    gen,
    clock: clockSource,
    ok: false,
    status: 'failed',
    measured: false,
    syncMs: null,
    syncMsMeasured: false,
    frameMs: null,
    frameMsStatus: FRAME_MS_STATUS.NOT_MEASURED,
    frameMsMeasured: false,
    renderer: RENDERER_STATUS.NOT_WIRED,
    normalizeMs: null,
    templateCompileMs: null,
    templatesCompiled: null,
    templatesReused: null,
    kernelMountMs: null,
    auditStepCount: null,
    fontOpenMs: null,
    boxes: null,
    templateCacheKey: null,
    wasmCompileTrace: null,
    wasmCompileTraceStatus: WASM_COMPILE_TRACE_STATUS.NOT_AVAILABLE,
    measuredFields: [],
    unmeasuredFields: [...MOUNT_TIMING_OPTIONAL_FIELDS],
    fieldStatus: buildFieldStatus(false, [], false),
    error: null,
    logLine: '',
  };
}

function formatSuccessLine(record) {
  const trace = record.wasmCompileTrace;
  const compiledFunctions = trace ? trace.compiledFunctions : null;
  const compiledBytes = trace ? trace.compiledBytes : null;
  return [
    MOUNT_TIMING_LOG_PREFIX,
    'mount',
    `game=${record.gameId}`,
    `syncMs=${formatNumber(record.syncMs)}`,
    `frameMs=${formatNumber(record.frameMs)}`,
    `frameMsStatus=${record.frameMsStatus}`,
    `gen=${record.gen === null ? 'null' : record.gen}`,
    `normalizeMs=${formatNumber(record.normalizeMs)}`,
    `templateCompileMs=${formatNumber(record.templateCompileMs)}`,
    `templatesCompiled=${formatNumber(record.templatesCompiled)}`,
    `templatesReused=${formatNumber(record.templatesReused)}`,
    `kernelMountMs=${formatNumber(record.kernelMountMs)}`,
    `auditStepCount=${formatNumber(record.auditStepCount)}`,
    `fontOpenMs=${formatNumber(record.fontOpenMs)}`,
    `boxes=${formatNumber(record.boxes)}`,
    `templateCacheKey=${record.templateCacheKey === null ? 'null' : record.templateCacheKey}`,
    `wasmCompileTraceStatus=${record.wasmCompileTraceStatus}`,
    `wasmCompiledFunctions=${formatNumber(compiledFunctions)}`,
    `wasmCompiledBytes=${formatNumber(compiledBytes)}`,
    `clock=${record.clock === null ? 'unknown' : record.clock}`,
  ].join(' ');
}

function formatFailureLine(gameId, code, stage, message) {
  const safeStage = sanitizeStageToken(stage);
  return [
    MOUNT_TIMING_LOG_PREFIX,
    'mount failed',
    `game=${gameId === null ? 'null' : gameId}`,
    `code=${code}`,
    `stage=${safeStage === null ? 'null' : safeStage}`,
    `message=${JSON.stringify(message)}`,
  ].join(' ');
}

function makeFailureOutcome({ gameId, gen, clockSource, errorInfo, logger, attemptEmit }) {
  const failureLine = formatFailureLine(gameId, errorInfo.code, errorInfo.stage, errorInfo.message);
  let logged = false;
  if (attemptEmit && typeof logger === 'function') {
    try {
      logger(failureLine);
      logged = true;
    } catch {
      logged = false;
    }
  }
  const record = buildBaseRecord(gameId, gen, clockSource);
  record.error = { ...errorInfo };
  record.logLine = failureLine;
  return {
    ok: false,
    status: 'failed',
    schemaVersion: WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION,
    evidenceLayer: WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER,
    record,
    result: undefined,
    error: { ...errorInfo },
    logLine: failureLine,
    logged,
  };
}

function errorInfoFromThrown(e, firstFailure, firstFailureInfo, currentStage) {
  const stageOrNull = currentStage === null ? null : currentStage;
  if (e === firstFailure && firstFailureInfo) {
    return {
      code: firstFailureInfo.code,
      message: firstFailureInfo.message,
      stage: firstFailureInfo.stage !== null ? firstFailureInfo.stage : stageOrNull,
      field: firstFailureInfo.field,
    };
  }
  if (e instanceof WxEngineMountTimingError) {
    return {
      code: e.code,
      message: e.message,
      stage: e.stage !== undefined && e.stage !== null ? e.stage : stageOrNull,
      field: e.field !== undefined && e.field !== null ? e.field : null,
    };
  }
  return {
    code: WX_MOUNT_TIMING_ERROR_CODES.INTERNAL_ERROR,
    message: errorMessage(e),
    stage: stageOrNull,
    field: null,
  };
}

// 运行一次同步 mount 并记录分段计时、分项指标与结构化日志。
// 选项（仅允许以下键，未知键 fail-closed）：
//   gameId       必填，日志安全 token（/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/）
//   gen          可选，非负安全整数（generation）；缺省记录 null
//   clock        可选，函数或 { now() }；缺省 performance.now → Date.now
//   log          可选，接收单行字符串的函数；缺省 console.log
//   mount        必填，同步函数 (timer) => result；返回 thenable 一律 fail-closed
//   compileTrace 可选，同步 hook (ctx) => null|{ compiledFunctions?, compiledBytes? }
//   renderer     可选（M450），对象且暴露可调用 renderFrame(reason)；mount 返回后用同一
//                注入 clock 包住一次 renderFrame('mount-first-frame') 调用测得 frameMs
// timer 提供：
//   timer.stage('normalize'|'templateCompile'|'kernelMount'|'fontOpen', fn)
//   timer.setMetric(name, value)  // name ∈ MS 字段 / COUNT 字段 / templateCacheKey
// 返回 { ok, status, schemaVersion, evidenceLayer, record, result, error, logLine, logged }。
// 任何异常/非法输入都不抛未控错误，返回 ok:false 的结构化结果并尽力输出失败日志行。
export function withMountTiming(options) {
  if (!isPlainObject(options)) {
    return makeFailureOutcome({
      gameId: null,
      gen: null,
      clockSource: null,
      errorInfo: makeErrorInfo(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
        `withMountTiming: options must be a plain object, got ${describeValue(options)}`,
        { field: 'options' },
      ),
      logger: null,
      attemptEmit: false,
    });
  }

  const logResolution = { logger: null, error: makeErrorInfo(WX_MOUNT_TIMING_ERROR_CODES.LOG_UNAVAILABLE, 'withMountTiming: logger resolution aborted', { field: 'log' }) };
  let gameId = null;
  let gen = null;
  let clockSource = null;
  let currentStage = null;
  let firstFailure = null;
  let firstFailureInfo = null;

  const fail = (code, message, extras = {}) => {
    const err = new WxEngineMountTimingError(message, code, extras);
    if (!firstFailure) {
      firstFailure = err;
      firstFailureInfo = makeErrorInfo(code, message, extras);
    }
    throw err;
  };

  try {
    let resolvedLog;
    try {
      resolvedLog = resolveLogger(options.log);
    } catch (e) {
      resolvedLog = {
        logger: null,
        error: makeErrorInfo(
          WX_MOUNT_TIMING_ERROR_CODES.INVALID_LOG,
          `withMountTiming: reading options.log threw: ${errorMessage(e)}`,
          { field: 'log' },
        ),
      };
    }
    logResolution.logger = resolvedLog.logger;
    logResolution.error = resolvedLog.error;

    if (typeof options.gameId !== 'string' || !GAME_ID_RE.test(options.gameId)) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_GAME_ID,
        `withMountTiming: options.gameId must be a non-empty log-safe token matching ${GAME_ID_RE} (no whitespace/control/"="), got ${describeValue(options.gameId)}`,
        { field: 'gameId' },
      );
    }
    gameId = options.gameId;

    for (const key of Object.keys(options)) {
      if (!ALLOWED_OPTION_KEYS.includes(key)) {
        fail(
          WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
          `withMountTiming: unknown option "${key}" (allowed: ${ALLOWED_OPTION_KEYS.join(', ')})`,
          { field: key },
        );
      }
    }

    if (options.gen === undefined || options.gen === null) {
      gen = null;
    } else if (typeof options.gen !== 'number' || !Number.isSafeInteger(options.gen) || options.gen < 0) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_GEN,
        `withMountTiming: options.gen must be a non-negative safe integer or omitted, got ${describeValue(options.gen)}`,
        { field: 'gen' },
      );
    } else {
      gen = options.gen;
    }

    if (logResolution.error) {
      fail(logResolution.error.code, logResolution.error.message, { field: logResolution.error.field });
    }

    const clock = resolveClock(options.clock);
    clockSource = clock.source;

    if (typeof options.mount !== 'function') {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_MOUNT,
        `withMountTiming: options.mount must be a function, got ${describeValue(options.mount)}`,
        { field: 'mount' },
      );
    }

    const compileTraceOption = options.compileTrace;
    if (compileTraceOption !== undefined && compileTraceOption !== null && typeof compileTraceOption !== 'function') {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
        `withMountTiming: options.compileTrace must be a function hook or omitted, got ${describeValue(compileTraceOption)}`,
        { field: 'compileTrace' },
      );
    }

    const rendererResolution = resolveRenderer(options.renderer, fail);

    const readClock = createClockReader(clock, fail);
    const metrics = new Map();
    const t0 = readClock('mount:start');

    const timer = Object.freeze({
      gameId,
      gen,
      clockSource: clock.source,
      stage(name, fn) {
        if (firstFailure) throw firstFailure;
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(STAGE_FIELD_BY_NAME, name)) {
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.INVALID_STAGE,
            `timer.stage: unknown stage ${describeStageName(name)} (allowed: ${MOUNT_TIMING_STAGES.map((s) => s.stage).join(', ')})`,
            { stage: sanitizeStageToken(name), field: 'stage' },
          );
        }
        const field = STAGE_FIELD_BY_NAME[name];
        if (metrics.has(field)) {
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.DUPLICATE_STAGE,
            `timer.stage: stage "${name}" was already measured (field ${field})`,
            { stage: name, field },
          );
        }
        if (typeof fn !== 'function') {
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.INVALID_STAGE,
            `timer.stage(${name}): fn must be a function, got ${describeValue(fn)}`,
            { stage: name, field: 'stage' },
          );
        }
        const start = readClock(`stage:${name}:start`);
        currentStage = name;
        let value;
        let userError = null;
        try {
          value = fn();
        } catch (e) {
          userError = e;
        }
        if (userError !== null) {
          if (userError === firstFailure) throw userError;
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.MOUNT_FAILED,
            `mount stage "${name}" threw: ${errorMessage(userError)}`,
            { stage: name },
          );
        }
        if (firstFailure) throw firstFailure;
        if (isThenable(value)) {
          suppressThenableRejection(value);
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.ASYNC_MOUNT_UNSUPPORTED,
            `timer.stage(${name}) returned a thenable; wx mount timing measures synchronous stages only`,
            { stage: name },
          );
        }
        const end = readClock(`stage:${name}:end`);
        const rawDurationMs = end - start;
        if (!Number.isFinite(round6(rawDurationMs))) {
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.INVALID_CLOCK_VALUE,
            `clock delta for stage "${name}" must be a finite non-negative number after rounding, got ${describeValue(rawDurationMs)}`,
            { stage: name, field: 'clock' },
          );
        }
        const durationMs = normalizeDurationMs(field, rawDurationMs, fail);
        metrics.set(field, durationMs);
        currentStage = null;
        return value;
      },
      setMetric(name, value) {
        if (firstFailure) throw firstFailure;
        if (typeof name !== 'string' || !SETTABLE_METRIC_FIELDS.includes(name)) {
          fail(
            WX_MOUNT_TIMING_ERROR_CODES.UNKNOWN_METRIC,
            `timer.setMetric: unknown or non-settable metric ${describeValue(name)} (settable: ${SETTABLE_METRIC_FIELDS.join(', ')})`,
            { field: typeof name === 'string' ? name : null },
          );
        }
        if (metrics.has(name)) {
          fail(WX_MOUNT_TIMING_ERROR_CODES.DUPLICATE_METRIC, `timer.setMetric: metric "${name}" was already recorded`, { field: name });
        }
        let normalized;
        if (MOUNT_TIMING_MS_FIELDS.includes(name)) normalized = normalizeDurationMs(name, value, fail);
        else if (MOUNT_TIMING_COUNT_FIELDS.includes(name)) normalized = normalizeCountField(name, value, fail);
        else normalized = normalizeCacheKeyField(value, fail);
        metrics.set(name, normalized);
      },
    });

    let userResult;
    let userThrew = false;
    let userError = null;
    try {
      userResult = options.mount(timer);
    } catch (e) {
      userThrew = true;
      userError = e;
    }
    if (userThrew) {
      if (userError === firstFailure) throw userError;
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.MOUNT_FAILED,
        `mount(${gameId}) threw${currentStage ? ` during stage "${currentStage}"` : ''}: ${errorMessage(userError)}`,
        { stage: currentStage },
      );
    }
    if (isThenable(userResult)) {
      suppressThenableRejection(userResult);
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.ASYNC_MOUNT_UNSUPPORTED,
        `mount(${gameId}) returned a thenable; syncMs only measures synchronous mount (do not pass an async mount)`,
        { stage: currentStage },
      );
    }
    if (firstFailure) throw firstFailure;
    currentStage = null;
    const t1 = readClock('mount:end');
    const syncMsRaw = t1 - t0;
    const syncMs = round6(syncMsRaw);
    if (!Number.isFinite(syncMs)) {
      fail(
        WX_MOUNT_TIMING_ERROR_CODES.INVALID_CLOCK_VALUE,
        `clock delta across mount must be a finite non-negative number after rounding, got ${describeValue(syncMsRaw)}`,
        { field: 'clock' },
      );
    }

    let frameMs = null;
    let frameMsStatus = FRAME_MS_STATUS.NOT_MEASURED;
    let rendererStatus = RENDERER_STATUS.NOT_WIRED;
    if (rendererResolution !== null) {
      const frameStart = readClock('frame:start');
      let frameReturn;
      let frameThrew = false;
      let frameError = null;
      try {
        frameReturn = rendererResolution.renderFrame.call(rendererResolution.renderer, 'mount-first-frame');
      } catch (e) {
        frameThrew = true;
        frameError = e;
      }
      if (frameThrew) {
        fail(
          WX_MOUNT_TIMING_ERROR_CODES.MOUNT_FAILED,
          `renderer.renderFrame threw: ${errorMessage(frameError)}`,
          { field: 'renderer' },
        );
      }
      if (isThenable(frameReturn)) {
        suppressThenableRejection(frameReturn);
        fail(
          WX_MOUNT_TIMING_ERROR_CODES.ASYNC_MOUNT_UNSUPPORTED,
          'renderer.renderFrame returned a thenable; wx mount timing measures synchronous render calls only',
          { field: 'renderer' },
        );
      }
      const frameEnd = readClock('frame:end');
      const frameRaw = frameEnd - frameStart;
      if (!Number.isFinite(round6(frameRaw))) {
        fail(
          WX_MOUNT_TIMING_ERROR_CODES.INVALID_CLOCK_VALUE,
          `clock delta across renderer.renderFrame must be a finite non-negative number after rounding, got ${describeValue(frameRaw)}`,
          { field: 'clock' },
        );
      }
      frameMs = normalizeDurationMs('frameMs', frameRaw, fail);
      frameMsStatus = FRAME_MS_STATUS.MEASURED;
      rendererStatus = RENDERER_STATUS.WIRED;
    }

    let trace = null;
    let traceStatus = WASM_COMPILE_TRACE_STATUS.NOT_AVAILABLE;
    if (typeof compileTraceOption === 'function') {
      let rawTrace;
      let traceThrew = false;
      let traceError = null;
      try {
        rawTrace = compileTraceOption(Object.freeze({ gameId, gen }));
      } catch (e) {
        traceThrew = true;
        traceError = e;
      }
      if (traceThrew) {
        fail(
          WX_MOUNT_TIMING_ERROR_CODES.COMPILE_TRACE_FAILED,
          `compileTrace hook threw: ${errorMessage(traceError)}`,
          { field: 'wasmCompileTrace' },
        );
      }
      if (isThenable(rawTrace)) {
        suppressThenableRejection(rawTrace);
        fail(
          WX_MOUNT_TIMING_ERROR_CODES.INVALID_COMPILE_TRACE,
          'compileTrace hook must be synchronous (returned a thenable)',
          { field: 'wasmCompileTrace' },
        );
      }
      if (rawTrace !== null && rawTrace !== undefined) {
        trace = normalizeWasmCompileTrace(rawTrace, fail);
        traceStatus = WASM_COMPILE_TRACE_STATUS.MEASURED;
        metrics.set('wasmCompileTrace', trace);
      }
    }

    const measuredFields = MOUNT_TIMING_OPTIONAL_FIELDS.filter((field) => metrics.has(field));
    const unmeasuredFields = MOUNT_TIMING_OPTIONAL_FIELDS.filter((field) => !metrics.has(field));
    const record = buildBaseRecord(gameId, gen, clock.source);
    record.ok = true;
    record.status = 'ok';
    record.measured = true;
    record.syncMs = syncMs;
    record.syncMsMeasured = true;
    record.frameMs = frameMs;
    record.frameMsStatus = frameMsStatus;
    record.frameMsMeasured = frameMsStatus === FRAME_MS_STATUS.MEASURED;
    record.renderer = rendererStatus;
    for (const field of MOUNT_TIMING_MS_FIELDS) {
      if (metrics.has(field)) record[field] = metrics.get(field);
    }
    for (const field of MOUNT_TIMING_COUNT_FIELDS) {
      if (metrics.has(field)) record[field] = metrics.get(field);
    }
    if (metrics.has('templateCacheKey')) record.templateCacheKey = metrics.get('templateCacheKey');
    record.wasmCompileTrace = trace;
    record.wasmCompileTraceStatus = traceStatus;
    record.measuredFields = measuredFields;
    record.unmeasuredFields = unmeasuredFields;
    record.fieldStatus = buildFieldStatus(true, measuredFields, frameMsStatus === FRAME_MS_STATUS.MEASURED);
    record.error = null;
    const successLine = formatSuccessLine(record);
    record.logLine = successLine;
    try {
      logResolution.logger(successLine);
    } catch (e) {
      return makeFailureOutcome({
        gameId,
        gen,
        clockSource: clock.source,
        errorInfo: makeErrorInfo(
          WX_MOUNT_TIMING_ERROR_CODES.LOG_FAILED,
          `logger threw while emitting mount log line: ${errorMessage(e)}`,
          { field: 'log' },
        ),
        logger: null,
        attemptEmit: false,
      });
    }
    return {
      ok: true,
      status: 'ok',
      schemaVersion: WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION,
      evidenceLayer: WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER,
      record,
      result: userResult,
      error: null,
      logLine: successLine,
      logged: true,
    };
  } catch (e) {
    const errorInfo = errorInfoFromThrown(e, firstFailure, firstFailureInfo, currentStage);
    return makeFailureOutcome({
      gameId,
      gen,
      clockSource,
      errorInfo,
      logger: logResolution.error ? null : logResolution.logger,
      attemptEmit: true,
    });
  }
}

// 绑定固定选项与 mount 回调，返回可重复调用的包装函数：
//   const mount = wrapMount((timer) => { ...; return result; }, { gameId, gen, clock, log });
//   const outcome = mount();               // 或 mount({ gen: 2, clock: nextClock })
// 每次调用都调用一次 withMountTiming 并输出一行日志；mountFn 收到 timer。
// overrides 可覆盖 gameId/gen/clock/log/compileTrace/renderer（mount 始终为 mountFn）。
// 任何非法输入（含 mountFn 非函数、options/overrides 非对象）都不抛错，返回 fail-closed 结果。
export function wrapMount(mountFn, options = {}) {
  const boundOptions = options === undefined ? {} : options;
  return function wrappedMount(overrides = {}) {
    try {
      if (!isPlainObject(boundOptions)) {
        return makeFailureOutcome({
          gameId: null,
          gen: null,
          clockSource: null,
          errorInfo: makeErrorInfo(
            WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
            `wrapMount: options must be a plain object, got ${describeValue(boundOptions)}`,
            { field: 'options' },
          ),
          logger: null,
          attemptEmit: false,
        });
      }
      let logResolution;
      try {
        logResolution = resolveLogger(boundOptions.log);
      } catch (e) {
        logResolution = {
          logger: null,
          error: makeErrorInfo(
            WX_MOUNT_TIMING_ERROR_CODES.INVALID_LOG,
            `wrapMount: reading options.log threw: ${errorMessage(e)}`,
            { field: 'log' },
          ),
        };
      }
      const safeGameId = typeof boundOptions.gameId === 'string' && GAME_ID_RE.test(boundOptions.gameId) ? boundOptions.gameId : null;
      const safeGen = typeof boundOptions.gen === 'number' && Number.isSafeInteger(boundOptions.gen) && boundOptions.gen >= 0
        ? boundOptions.gen
        : null;
      if (!isPlainObject(overrides)) {
        return makeFailureOutcome({
          gameId: safeGameId,
          gen: safeGen,
          clockSource: null,
          errorInfo: makeErrorInfo(
            WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
            `wrappedMount: overrides must be a plain object, got ${describeValue(overrides)}`,
            { field: 'overrides' },
          ),
          logger: logResolution.error ? null : logResolution.logger,
          attemptEmit: true,
        });
      }
      return withMountTiming({ ...boundOptions, ...overrides, mount: mountFn });
    } catch (e) {
      return makeFailureOutcome({
        gameId: null,
        gen: null,
        clockSource: null,
        errorInfo: makeErrorInfo(
          WX_MOUNT_TIMING_ERROR_CODES.INVALID_OPTIONS,
          `wrappedMount: failed to resolve options: ${errorMessage(e)}`,
          { field: 'options' },
        ),
        logger: null,
        attemptEmit: false,
      });
    }
  };
}
