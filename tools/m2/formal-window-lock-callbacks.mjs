// M427: real lock-protocol callback assembly for the M2 formal window.
//
// M378 (tools/harness/formal-window-lock-driver.mjs) requires injected
// callbacks (probeChrome / runProbes / runHostLoad / optional runOuterProbe)
// plus a frozen positive numeric probeBaseline. M387's runner accepts them as
// options, but its CLI cannot assemble them from the real wrapper tooling.
// This module assembles those callbacks by REUSING the existing wrapper
// tooling instead of spawning tools/bench-baseline/wrapper.mjs (which owns its
// own .team/chrome.lock and therefore must never be nested inside M378):
//
//   probeChrome   -> tools/bench-baseline/os-tools.mjs getChromeProcessRows() /
//                    getChromeProcessCount() + lock-lib computeChromeTreeCounts
//                    (own/foreign closure from ctx.rootPid, fail-closed -1 when
//                    the process list is unavailable)
//   runProbes     -> tools/bench-baseline/probe.mjs runKernelStepProbe (the
//                    same kernel_step segmented-median-v2 probe wrapper.mjs
//                    runs for preLock/preWindow/postWindow); rejects
//                    cpu-loop-v2-fallback / missing ratioValues / pass=false
//                    instead of returning a non-comparable number
//   runHostLoad   -> tools/harness/clean-window.mjs sampleHostLoadPctDefault
//   runOuterProbe -> tools/bench-baseline/probe.mjs runCpuLoopProbeInFreshProcess
//                    (the fresh Node child-process CPU probe behind
//                    wrapper.mjs runOuterCpuProbe -> primaryMs)
//   probeBaseline -> explicitly supplied frozen number, or read from the
//                    frozen baseline JSON (newBaseline.aggregate18Us) via the
//                    same resolveKernelProbeAssetPaths asset resolver
//
// Nothing here launches a browser, creates a lock, writes files or reads the
// real .team/ directory. probe.mjs / clean-window.mjs are imported lazily
// inside the default callbacks so constructing callbacks with injected fakes
// (tests) never triggers probe asset resolution or subprocesses.
//
// Entry points:
//   resolveM2FrozenProbeBaseline(options) -> Promise<frozen result>
//   createM2FormalLockCallbacks(options)  -> Promise<frozen result>
//     { schemaVersion, kind, tool, ok, callbacks, sources, errors, warnings, notes }
//   callbacks = { probeChrome, runProbes, runHostLoad, runOuterProbe?, probeBaseline }

import fs from 'node:fs';
import path from 'node:path';

import { KERNEL_PROBE_V2_METHOD, normalizeProbeMethod } from '../bench-baseline/probe-sampling.mjs';
import { computeChromeTreeCounts } from '../bench-baseline/lock-lib.mjs';
import { getChromeProcessCount, getChromeProcessRows } from '../bench-baseline/os-tools.mjs';

export const M2_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION = 'audit-m2-formal-lock-callbacks/1';
export const M2_FORMAL_LOCK_CALLBACKS_KIND = 'audit-m2-formal-lock-callbacks';
export const M2_FORMAL_LOCK_CALLBACKS_TOOL = 'audit-m2-formal-lock-callbacks';
export const M2_FORMAL_HOST_LOAD_WINDOW_MS = 200;
export const M2_FORMAL_PROBE_BASELINE_FIELD = 'newBaseline.aggregate18Us';

const ALLOWED_CALLBACK_OPTION_KEYS = Object.freeze([
  'probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe',
  'probeBaseline', 'baselineJsonPath', 'baselineReader',
  'readFile', 'resolveAssetPath',
  'getChromeProcessCount', 'getChromeProcessRows', 'computeChromeTreeCounts',
  'runKernelProbe', 'sampleHostLoad', 'runOuterProbeImpl',
  'rootPid', 'typoraRoot', 'probeMethod', 'hostLoadWindowMs', 'cwd', 'env',
  'includeOuterProbe',
]);

const FORBIDDEN_CALLBACK_OPTION_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'windowPolicy', 'policy',
  'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'prePostDriftThreshold', 'loadMaxPct',
  'probeAggregate', 'windowValid', 'outerMeta', 'runInWindow', 'teamDir', 'lockPath', 'slotsDir',
]);

// ---------------------------------------------------------------------------
// Safe helpers
// ---------------------------------------------------------------------------

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 117)}...` : value);
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'boolean') return String(value);
  return typeof value;
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string' && error.message.length > 0) return error.message.slice(0, 500);
  } catch {
    // fall through
  }
  try {
    return String(error).slice(0, 500);
  } catch {
    return '[unprintable error]';
  }
}

function readOwn(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  try {
    return { present: true, value: obj[key] };
  } catch (error) {
    return { present: true, unreadable: true, error: safeErrorMessage(error) };
  }
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function extractBaselineFromObject(doc) {
  if (!isPlainObject(doc)) return null;
  const nbField = readOwn(doc, 'newBaseline');
  if (nbField.present && !nbField.unreadable && isPlainObject(nbField.value)) {
    const aggregate = readOwn(nbField.value, 'aggregate18Us');
    if (aggregate.present && !aggregate.unreadable && isPositiveFinite(aggregate.value)) {
      return { probeBaseline: aggregate.value, field: M2_FORMAL_PROBE_BASELINE_FIELD };
    }
  }
  return null;
}

function normalizeBaselineNumberInput(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      const extracted = extractBaselineFromObject(parsed);
      if (extracted) return extracted.probeBaseline;
    } catch {
      return null;
    }
  }
  if (isPlainObject(value)) {
    const extracted = extractBaselineFromObject(value);
    if (extracted) return extracted.probeBaseline;
    const direct = readOwn(value, 'probeBaseline');
    if (direct.present && !direct.unreadable) return direct.value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Frozen probe baseline credential
// ---------------------------------------------------------------------------

async function resolveDefaultBaselineJsonPath({ typoraRoot, cwd }) {
  const probeMod = await import('../bench-baseline/probe.mjs');
  if (typeof probeMod.resolveKernelProbeAssetPaths !== 'function') {
    throw new Error('probe.mjs 未导出 resolveKernelProbeAssetPaths');
  }
  const paths = probeMod.resolveKernelProbeAssetPaths({ typoraRoot, cwd });
  if (!paths || typeof paths.baselineJson !== 'string' || paths.baselineJson.length === 0) {
    throw new Error('无法解析冻结探针基线资产路径（请显式传 probeBaseline 或 baselineJsonPath）');
  }
  return paths.baselineJson;
}

/**
 * Resolve the frozen probeBaseline credential (positive finite number).
 * Sources (in order): explicit positive number, baselineReader function,
 * baselineJsonPath (explicit or resolved from the frozen probe assets).
 * Never fabricates a baseline: unresolvable/invalid returns ok=false.
 *
 * @param {object} [options]
 * @returns {Promise<object>} deeply frozen { ok, probeBaseline, source, path, errors, warnings }
 */
export async function resolveM2FrozenProbeBaseline(options = {}) {
  const errors = [];
  const warnings = [];
  const finish = (probeBaseline, source, extra = {}) => deepFreeze({
    schemaVersion: M2_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION,
    kind: `${M2_FORMAL_LOCK_CALLBACKS_KIND}/baseline`,
    ok: errors.length === 0 && isPositiveFinite(probeBaseline),
    probeBaseline: errors.length === 0 && isPositiveFinite(probeBaseline) ? probeBaseline : null,
    source: errors.length === 0 && isPositiveFinite(probeBaseline) ? source : null,
    errors,
    warnings,
    ...extra,
  });

  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return finish(null, null);
  }

  const explicit = readOwn(options, 'probeBaseline');
  if (explicit.present && explicit.value !== undefined) {
    if (explicit.unreadable) {
      errors.push({ path: 'probeBaseline', code: 'unreadable-field', message: `probeBaseline 无法读取：${explicit.error}` });
      return finish(null, null);
    }
    if (!isPositiveFinite(explicit.value)) {
      errors.push({ path: 'probeBaseline', code: 'invalid-probe-baseline', message: `冻结探针基线必须为正有限数值（收到 ${describe(explicit.value)}）` });
      return finish(null, null);
    }
    return finish(explicit.value, 'explicit');
  }

  const reader = readOwn(options, 'baselineReader');
  if (reader.present && reader.value !== undefined) {
    if (reader.unreadable || typeof reader.value !== 'function') {
      errors.push({ path: 'baselineReader', code: 'invalid-option', message: 'baselineReader 必须为函数' });
      return finish(null, null);
    }
    const jsonPath = readOwn(options, 'baselineJsonPath');
    let raw;
    try {
      raw = await reader.value(jsonPath.present && typeof jsonPath.value === 'string' ? jsonPath.value : undefined);
    } catch (error) {
      errors.push({ path: 'baselineReader', code: 'baseline-read-failed', message: `baselineReader 抛错：${safeErrorMessage(error)}` });
      return finish(null, null);
    }
    const value = normalizeBaselineNumberInput(raw);
    if (!isPositiveFinite(value)) {
      errors.push({ path: 'baselineReader', code: 'invalid-probe-baseline', message: `baselineReader 未返回正有限基线（收到 ${describe(raw)}）` });
      return finish(null, null);
    }
    return finish(value, 'reader');
  }

  let jsonPath = null;
  const jsonPathField = readOwn(options, 'baselineJsonPath');
  const assetPathResolver = readOwn(options, 'resolveAssetPath');
  if (jsonPathField.present && jsonPathField.value !== undefined) {
    if (jsonPathField.unreadable || typeof jsonPathField.value !== 'string' || jsonPathField.value.trim().length === 0) {
      errors.push({ path: 'baselineJsonPath', code: 'invalid-option', message: 'baselineJsonPath 必须为非空字符串路径' });
      return finish(null, null);
    }
    jsonPath = path.resolve(jsonPathField.value);
  } else if (assetPathResolver.present && typeof assetPathResolver.value === 'function') {
    try {
      const resolved = await assetPathResolver.value({ typoraRoot: options.typoraRoot, cwd: options.cwd });
      if (typeof resolved !== 'string' || resolved.trim().length === 0) {
        errors.push({ path: 'resolveAssetPath', code: 'baseline-asset-unavailable', message: 'resolveAssetPath 未返回非空基线路径' });
        return finish(null, null);
      }
      jsonPath = path.resolve(resolved);
    } catch (error) {
      errors.push({ path: 'resolveAssetPath', code: 'baseline-asset-unavailable', message: `无法解析冻结探针基线资产：${safeErrorMessage(error)}` });
      return finish(null, null);
    }
  } else {
    try {
      jsonPath = await resolveDefaultBaselineJsonPath({ typoraRoot: options.typoraRoot, cwd: options.cwd });
    } catch (error) {
      errors.push({ path: 'baselineJsonPath', code: 'baseline-asset-unavailable', message: `无法解析冻结探针基线资产：${safeErrorMessage(error)}` });
      return finish(null, null);
    }
  }

  let text;
  try {
    const readFileField = readOwn(options, 'readFile');
    if (readFileField.present && typeof readFileField.value === 'function') {
      text = await readFileField.value(jsonPath, 'utf8');
    } else {
      text = fs.readFileSync(jsonPath, 'utf8');
    }
  } catch (error) {
    errors.push({ path: 'baselineJsonPath', code: 'baseline-read-failed', message: `无法读取冻结探针基线 ${jsonPath}：${safeErrorMessage(error)}` });
    return finish(null, null);
  }
  let doc;
  try {
    doc = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (error) {
    errors.push({ path: 'baselineJsonPath', code: 'baseline-parse-failed', message: `冻结探针基线 JSON 解析失败 ${jsonPath}：${safeErrorMessage(error)}` });
    return finish(null, null);
  }
  const extracted = extractBaselineFromObject(doc);
  if (extracted === null) {
    errors.push({
      path: 'baselineJsonPath',
      code: 'invalid-probe-baseline',
      message: `冻结探针基线缺少正有限字段 ${M2_FORMAL_PROBE_BASELINE_FIELD}（${jsonPath}）`,
    });
    return finish(null, null);
  }
  return finish(extracted.probeBaseline, 'baseline-json', { path: jsonPath });
}

// ---------------------------------------------------------------------------
// Default wrapper-tooling callbacks (lazy probe imports; never invoked here)
// ---------------------------------------------------------------------------

function makeDefaultProbeChrome({
  getChromeProcessRowsImpl,
  getChromeProcessCountImpl,
  computeChromeTreeCountsImpl,
  rootPid,
}) {
  return async function probeChrome(ctx) {
    const ctxRoot = ctx && (isPositiveInt(ctx.rootPid)
      ? ctx.rootPid
      : (isPositiveInt(ctx.browserRootPid) ? ctx.browserRootPid : null));
    const effectiveRoot = ctxRoot !== null ? ctxRoot : (isPositiveInt(rootPid) ? rootPid : null);
    let rows;
    try {
      rows = getChromeProcessRowsImpl();
    } catch {
      rows = null;
    }
    if (Array.isArray(rows)) {
      if (effectiveRoot !== null) {
        try {
          const counts = computeChromeTreeCountsImpl(rows, effectiveRoot);
          return {
            totalChrome: counts.totalChromeCount,
            ownChrome: counts.ownChromeCount,
            foreignChrome: counts.foreignChromeCount,
          };
        } catch {
          return -1;
        }
      }
      return { totalChrome: rows.length, ownChrome: 0, foreignChrome: rows.length };
    }
    let count;
    try {
      count = getChromeProcessCountImpl();
    } catch {
      return -1;
    }
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return -1;
    if (count === 0) return { totalChrome: 0, ownChrome: 0, foreignChrome: 0 };
    // Without process rows the own/foreign split cannot be proven; fail closed
    // by reporting every process as foreign.
    return { totalChrome: count, ownChrome: 0, foreignChrome: count };
  };
}

function makeDefaultRunProbes({ runKernelProbeImpl, method, typoraRoot }) {
  return async function runProbes(phase, ctx) {
    const label = `m2-formal-${typeof phase === 'string' && phase.length > 0 ? phase : 'probe'}-${ctx && typeof ctx.windowId === 'string' ? ctx.windowId : 'window'}`;
    const probe = await runKernelProbeImpl({
      label,
      thresholdPct: KERNEL_PROBE_V2_METHOD.thresholdPct,
      method,
      typoraRoot,
    });
    if (!probe || typeof probe !== 'object') {
      throw new Error('kernel probe 返回值非法（期望 probe 对象）');
    }
    if (probe.fallback === true || probe.assetsAvailable === false) {
      throw new Error(`kernel probe 回退不可用于正式窗：${probe.fallbackReason || 'kernel-probe-assets-unavailable'}`);
    }
    if (!Array.isArray(probe.ratioValues) || probe.ratioValues.length === 0) {
      throw new Error('kernel probe 缺少 ratioValues（拒绝 fallback/不完整探针）');
    }
    if (probe.pass !== true) {
      throw new Error(`kernel probe pass=false（maxDeviationPct=${probe.maxDeviationPct}）`);
    }
    const value = probe.primaryUs !== undefined
      ? probe.primaryUs
      : (probe.current && typeof probe.current === 'object' ? probe.current.aggregate18Us : undefined);
    if (!isPositiveFinite(value)) {
      throw new Error('kernel probe 未产出正有限 primaryUs/aggregate18Us');
    }
    return value;
  };
}

function makeDefaultRunHostLoad({ sampleHostLoadImpl, hostLoadWindowMs }) {
  return async function runHostLoad() {
    const pct = await sampleHostLoadImpl(hostLoadWindowMs);
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new Error(`host load 采样返回非法值（收到 ${describe(pct)}）`);
    }
    return pct;
  };
}

function makeDefaultRunOuterProbe({ runOuterProbeImpl, method }) {
  return async function runOuterProbe(phase) {
    const label = `m2-formal-${typeof phase === 'string' && phase.length > 0 ? phase : 'outer'}-cpu`;
    const res = await runOuterProbeImpl({ label, method });
    if (typeof res === 'number') {
      if (!isPositiveFinite(res)) throw new Error('outer CPU 探针未返回正有限值');
      return res;
    }
    if (res && typeof res === 'object') {
      if (res.ok === false) throw new Error(`outer CPU 探针失败：${res.error || 'unknown'}`);
      const probe = res.probe && typeof res.probe === 'object' ? res.probe : res;
      const value = probe.primaryMs !== undefined ? probe.primaryMs : probe.value;
      if (isPositiveFinite(value)) return value;
    }
    throw new Error('outer CPU 探针未产出正有限 primaryMs');
  };
}

async function defaultRunKernelProbe(options) {
  const mod = await import('../bench-baseline/probe.mjs');
  return mod.runKernelStepProbe(options);
}

async function defaultSampleHostLoad(windowMs) {
  const mod = await import('../harness/clean-window.mjs');
  return mod.sampleHostLoadPctDefault(windowMs);
}

async function defaultRunCpuProbeInFreshProcess(options) {
  const mod = await import('../bench-baseline/probe.mjs');
  return mod.runCpuLoopProbeInFreshProcess(options);
}

// ---------------------------------------------------------------------------
// Callback assembly
// ---------------------------------------------------------------------------

/**
 * Assemble real lock-protocol callbacks for M378/M387 from wrapper tooling.
 * Every callback can be overridden with a fake for pure Node tests; building
 * callbacks never invokes them.
 *
 * @param {object} [options]
 * @returns {Promise<object>} deeply frozen
 *   { schemaVersion, kind, tool, ok, callbacks, sources, errors, warnings, notes }
 */
export async function createM2FormalLockCallbacks(options = {}) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const finish = (callbacks, sources) => deepFreeze({
    schemaVersion: M2_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION,
    kind: M2_FORMAL_LOCK_CALLBACKS_KIND,
    tool: M2_FORMAL_LOCK_CALLBACKS_TOOL,
    ok: errors.length === 0 && callbacks !== null,
    callbacks: errors.length === 0 ? callbacks : null,
    sources: errors.length === 0 ? sources : null,
    errors,
    warnings,
    notes,
  });

  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return finish(null, null);
  }
  let keys = [];
  try {
    keys = Object.keys(options);
  } catch (error) {
    errors.push({ path: 'options', code: 'unreadable-field', message: `options 键无法枚举：${safeErrorMessage(error)}` });
    return finish(null, null);
  }
  for (const key of keys) {
    if (FORBIDDEN_CALLBACK_OPTION_KEYS.includes(key)) {
      errors.push({ path: key, code: 'threshold-override-rejected', message: `${key} 被拒绝：锁阈值/窗口声明/锁目标不属回调装配层` });
    } else if (!ALLOWED_CALLBACK_OPTION_KEYS.includes(key)) {
      errors.push({ path: key, code: 'unexpected-option', message: `未知选项 ${key}（只接受 ${ALLOWED_CALLBACK_OPTION_KEYS.join(', ')}）` });
    }
  }

  const probeChromeField = readOwn(options, 'probeChrome');
  if (probeChromeField.present && probeChromeField.value !== undefined && probeChromeField.value !== null && typeof probeChromeField.value !== 'function') {
    errors.push({ path: 'probeChrome', code: 'invalid-option', message: 'probeChrome 必须为函数' });
  }
  for (const key of ['runProbes', 'runHostLoad', 'runOuterProbe', 'baselineReader', 'readFile', 'resolveAssetPath',
    'getChromeProcessCount', 'getChromeProcessRows', 'computeChromeTreeCounts', 'runKernelProbe', 'sampleHostLoad', 'runOuterProbeImpl']) {
    const field = readOwn(options, key);
    if (field.present && field.value !== undefined && field.value !== null && typeof field.value !== 'function') {
      errors.push({ path: key, code: 'invalid-option', message: `${key} 必须为函数` });
    }
  }
  const includeOuterField = readOwn(options, 'includeOuterProbe');
  let includeOuterProbe = true;
  if (includeOuterField.present && includeOuterField.value !== undefined) {
    if (includeOuterField.unreadable || typeof includeOuterField.value !== 'boolean') {
      errors.push({ path: 'includeOuterProbe', code: 'invalid-option', message: 'includeOuterProbe 必须为布尔值' });
    } else {
      includeOuterProbe = includeOuterField.value;
    }
  }
  const hostLoadWindowField = readOwn(options, 'hostLoadWindowMs');
  let hostLoadWindowMs = M2_FORMAL_HOST_LOAD_WINDOW_MS;
  if (hostLoadWindowField.present && hostLoadWindowField.value !== undefined) {
    if (hostLoadWindowField.unreadable || !isPositiveFinite(hostLoadWindowField.value)) {
      errors.push({ path: 'hostLoadWindowMs', code: 'invalid-option', message: `hostLoadWindowMs 必须为正有限毫秒（收到 ${describe(hostLoadWindowField.value)}）` });
    } else {
      hostLoadWindowMs = hostLoadWindowField.value;
    }
  }
  const rootPidField = readOwn(options, 'rootPid');
  let rootPid = null;
  if (rootPidField.present && rootPidField.value !== undefined && rootPidField.value !== null) {
    if (rootPidField.unreadable || !isPositiveInt(rootPidField.value)) {
      errors.push({ path: 'rootPid', code: 'invalid-option', message: 'rootPid 必须为正整数' });
    } else {
      rootPid = rootPidField.value;
    }
  }
  let method = KERNEL_PROBE_V2_METHOD.methodId;
  const methodField = readOwn(options, 'probeMethod');
  if (methodField.present && methodField.value !== undefined) {
    if (methodField.unreadable || typeof methodField.value !== 'string') {
      errors.push({ path: 'probeMethod', code: 'invalid-option', message: 'probeMethod 必须为字符串' });
    } else {
      try {
        method = normalizeProbeMethod(methodField.value);
      } catch (error) {
        errors.push({ path: 'probeMethod', code: 'invalid-option', message: safeErrorMessage(error) });
      }
    }
  }

  const baselineOptions = {};
  for (const key of ['probeBaseline', 'baselineJsonPath', 'baselineReader', 'readFile', 'resolveAssetPath', 'typoraRoot', 'cwd']) {
    const field = readOwn(options, key);
    if (!field.present || field.value === undefined) continue;
    if (field.unreadable) {
      errors.push({ path: key, code: 'unreadable-field', message: `${key} 无法读取：${field.error}` });
      continue;
    }
    baselineOptions[key] = field.value;
  }
  if (hasOwn(baselineOptions, 'probeBaseline') && typeof baselineOptions.probeBaseline !== 'number') {
    errors.push({ path: 'probeBaseline', code: 'invalid-probe-baseline', message: `冻结探针基线必须为正有限数值（收到 ${describe(baselineOptions.probeBaseline)}）` });
  }
  const baseline = errors.length > 0
    ? { ok: false, errors: [], warnings: [] }
    : await resolveM2FrozenProbeBaseline(baselineOptions);
  if (!baseline.ok) {
    for (const e of baseline.errors) {
      errors.push({ path: e.path, code: e.code, message: `冻结探针基线不可用：${e.message}` });
    }
  }

  if (errors.length > 0) return finish(null, null);

  const sources = {};
  let probeChrome;
  if (typeof options.probeChrome === 'function') {
    probeChrome = options.probeChrome;
    sources.probeChrome = 'injected';
  } else {
    probeChrome = makeDefaultProbeChrome({
      getChromeProcessRowsImpl: typeof options.getChromeProcessRows === 'function' ? options.getChromeProcessRows : getChromeProcessRows,
      getChromeProcessCountImpl: typeof options.getChromeProcessCount === 'function' ? options.getChromeProcessCount : getChromeProcessCount,
      computeChromeTreeCountsImpl: typeof options.computeChromeTreeCounts === 'function' ? options.computeChromeTreeCounts : computeChromeTreeCounts,
      rootPid,
    });
    sources.probeChrome = 'wrapper-tooling';
  }

  let runProbes;
  if (typeof options.runProbes === 'function') {
    runProbes = options.runProbes;
    sources.runProbes = 'injected';
  } else {
    runProbes = makeDefaultRunProbes({
      runKernelProbeImpl: typeof options.runKernelProbe === 'function' ? options.runKernelProbe : defaultRunKernelProbe,
      method,
      typoraRoot: typeof options.typoraRoot === 'string' && options.typoraRoot.length > 0 ? options.typoraRoot : undefined,
    });
    sources.runProbes = 'wrapper-tooling';
  }

  let runHostLoad;
  if (typeof options.runHostLoad === 'function') {
    runHostLoad = options.runHostLoad;
    sources.runHostLoad = 'injected';
  } else {
    runHostLoad = makeDefaultRunHostLoad({
      sampleHostLoadImpl: typeof options.sampleHostLoad === 'function' ? options.sampleHostLoad : defaultSampleHostLoad,
      hostLoadWindowMs,
    });
    sources.runHostLoad = 'wrapper-tooling';
  }

  let runOuterProbe;
  if (options.runOuterProbe === null) {
    sources.runOuterProbe = 'disabled';
  } else if (typeof options.runOuterProbe === 'function') {
    runOuterProbe = options.runOuterProbe;
    sources.runOuterProbe = 'injected';
  } else if (includeOuterProbe) {
    runOuterProbe = makeDefaultRunOuterProbe({
      runOuterProbeImpl: typeof options.runOuterProbeImpl === 'function'
        ? options.runOuterProbeImpl
        : defaultRunCpuProbeInFreshProcess,
      method,
    });
    sources.runOuterProbe = 'wrapper-tooling';
  } else {
    sources.runOuterProbe = 'disabled';
  }

  sources.probeBaseline = baseline.source;
  if (baseline.path) sources.probeBaselinePath = baseline.path;

  const callbacks = {
    probeChrome,
    runProbes,
    runHostLoad,
    probeBaseline: baseline.probeBaseline,
  };
  if (runOuterProbe !== undefined) callbacks.runOuterProbe = runOuterProbe;

  notes.push('回调装配不启动浏览器、不创建 chrome.lock、不嵌套 wrapper；所有探针/负载/进程函数均由 M378 在锁协议阶段调用');
  return finish(callbacks, sources);
}

export const M2_FORMAL_LOCK_CALLBACKS = Object.freeze({
  schemaVersion: M2_FORMAL_LOCK_CALLBACKS_SCHEMA_VERSION,
  kind: M2_FORMAL_LOCK_CALLBACKS_KIND,
  tool: M2_FORMAL_LOCK_CALLBACKS_TOOL,
  probeBaselineField: M2_FORMAL_PROBE_BASELINE_FIELD,
  hostLoadWindowMs: M2_FORMAL_HOST_LOAD_WINDOW_MS,
  probeMethod: KERNEL_PROBE_V2_METHOD.methodId,
  allowedOptionKeys: ALLOWED_CALLBACK_OPTION_KEYS,
  forbiddenOptionKeys: FORBIDDEN_CALLBACK_OPTION_KEYS,
});
