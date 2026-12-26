// M427: in-process launcher for the M2 formal single window
// (audit-m2-formal-window-launch/1).
//
// Why this module exists:
//   M387 (tools/m2/formal-window-run.mjs) owns the end-to-end single-window
//   chain (M378 lock protocol + M360 10-phase orchestrator + M354/M346/M339),
//   but its runner options must be injected with real lock callbacks
//   (probeChrome / runProbes / runHostLoad / runOuterProbe / probeBaseline) and
//   real window drivers (M364 createM2FormalWindowDrivers). Its CLI cannot
//   assemble those from the wrapper tooling. Never nest the M238 wrapper
//   (tools/bench-baseline/wrapper.mjs): it owns its own .team/chrome.lock.
//   This launcher drives M387 IN-PROCESS and assembles everything the runner
//   needs before a single lock is touched:
//
//     - explicit lock target (teamDir OR lockPath + slotsDir; conflicting
//       targets are rejected up-front with lock-target-conflict so two lock
//       paths can never be created); never defaults to a real .team/ dir;
//     - lock callbacks from M427 formal-window-lock-callbacks.mjs (reusing
//       wrapper tooling: probeChrome / runProbes / runHostLoad / runOuterProbe
//       / frozen probeBaseline) or injected fakes for tests;
//     - M2 driver binding via M427 formal-window-drivers-module.mjs (declarative
//       config -> M364 deps/drivers, or direct drivers / driverDeps /
//       runnerInput pass-through); outerMeta injection is rejected (M387 binds
//       the final outerMeta from M378's lock protocol);
//     - windowOutcome aggregation via M427 formal-window-outcome.mjs; validated
//       telemetry / sampleCounts are mapped onto M387's windowTelemetry /
//       sampleCounts options; missing fields stay absent (fail-closed null /
//       false / missing blocks) and never become fabricated zeros;
//     - then calls the M387 runner (runM2FormalWindowEndToEnd by default) with
//       dryRun=false or dryRun=true (default dry-run: no runner/callback/
//       probe/driver/clock invocation and no writes; the only possible fs
//       work is the read-only frozen-baseline resolution inside the default
//       lock callbacks).
//
// What this module is / is not
// ----------------------------
//   - Pure Node; no browser/Playwright/child_process import, never imports or
//     spawns wrapper.mjs, never creates a second lock, never writes files,
//     never touches reports/ and never accepts threshold/window-policy
//     overrides (launcher rejects them; M387/M378/M360 also reject them).
//   - Lock acquisition, probe invocation, driver invocation, outerMeta
//     adjudication and bundle/report/verdict building all stay owned by
//     M387/M378/M360; the launcher only assembles options and returns the
//     runner result inside a launch envelope.
//   - Preflight problems (lock-target conflict, invalid callbacks, invalid
//     input config, malformed outcomeFacts, unknown/forbidden options, options
//     rejected by the runner's own dry-run plan) return a fail-closed envelope
//     with exitCode=2 and runner=null WITHOUT calling the runner (nothing
//     touched).
//   - Exit codes mirror M387: 0 = dry-run plan valid or executed window valid
//     + formal pass; 1 = executed and evaluator rejected the report; 2 =
//     usage/config/preflight error, runner throw/abnormal result, or executed
//     run failed closed before a report existed.
//
// Entry points:
//   buildM2FormalWindowLaunchPlan(options) -> Promise<plan> (no runner call)
//   runM2FormalWindowLaunch(options)       -> Promise<deeply frozen envelope>

import crypto from 'node:crypto';
import path from 'node:path';

import {
  buildM2FormalWindowRunPlan,
  runM2FormalWindowEndToEnd,
} from './formal-window-run.mjs';
import { createM2FormalLockCallbacks } from './formal-window-lock-callbacks.mjs';
import { buildM2FormalWindowRunnerInput } from './formal-window-drivers-module.mjs';
import { createM2FormalWindowDrivers } from './formal-window-drivers.mjs';
import {
  aggregateM2FormalWindowOutcome,
  toM2FormalRunnerOutcomeOptions,
} from './formal-window-outcome.mjs';

export const M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION = 'audit-m2-formal-window-launch/1';
export const M2_FORMAL_WINDOW_LAUNCH_KIND = 'audit-m2-formal-window-launch';
export const M2_FORMAL_WINDOW_LAUNCH_TOOL = 'audit-m2-formal-window-launch';

export const M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES = Object.freeze({
  PASS: 0,
  EVALUATOR_REJECT: 1,
  USAGE_ERROR: 2,
});

export const M2_FORMAL_WINDOW_LAUNCH_DEFAULTS = Object.freeze({
  dryRun: true,
  owner: 'audit-m2-formal-launcher',
  task: 'M2',
});

const ALLOWED_LAUNCH_KEYS = Object.freeze([
  'dryRun', 'windowId', 'phaseTimeoutMs', 'generatedAt',
  'teamDir', 'lockPath', 'slotsDir',
  'callbacks',
  'probeBaseline', 'baselineJsonPath', 'baselineReader', 'readFile', 'resolveAssetPath',
  'typoraRoot', 'probeMethod', 'hostLoadWindowMs', 'rootPid', 'includeOuterProbe',
  'drivers', 'driverDeps', 'runnerInput', 'input',
  'windowOutcome', 'outcomeFacts',
  'lock', 'runnerFn', 'signal',
]);

const FORBIDDEN_LAUNCH_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta',
  'windowValid', 'exclusiveWindow', 'outerMeta', 'outerMetaPath', 'bundle', 'report', 'verdict',
  'approvals', 'formalPass', 'overallPass', 'accepted',
]);

const CALLBACK_KEYS = Object.freeze([
  'probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe', 'probeBaseline',
]);

const LOCK_PASS_THROUGH_KEYS = Object.freeze([
  'fs', 'listSlots', 'now', 'sleep', 'setTimeout', 'clearTimeout',
  'token', 'pid', 'owner', 'task', 'quiet', 'rootPid', 'probeAggregate',
  'loadSamples', 'onDrainSample',
  'drainPollMs', 'drainMaxMs', 'drainConsecutiveClean', 'drainMinCleanIntervalMs', 'drainMaxRounds',
  'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'prePostDriftThreshold', 'loadMaxPct',
  'healthPollMs', 'postChromeWaitMs', 'postChromePollMs',
  'inWindowTimeoutMs', 'runInWindowTimeoutMs',
]);

const LOCK_RESERVED_KEYS = Object.freeze([
  'teamDir', 'lockPath', 'slotsDir',
  'probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe',
  'probeBaseline', 'baselineProbe', 'baselineThroughput',
  'drivers', 'dryRun', 'windowId', 'phaseTimeoutMs', 'generatedAt',
  'approvals', 'sampleCounts', 'windowTelemetry', 'signal', 'callbacks', 'runnerFn',
]);

const RUNNER_INPUT_KEYS = Object.freeze(['drivers', 'driverDeps', 'windowOutcome']);
const OUTER_META_KEYS = Object.freeze(['outerMeta', 'outerMetaPath']);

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
  if (Array.isArray(value)) return 'array';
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
    return { present: true, value: undefined, unreadable: true, error: safeErrorMessage(error) };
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

function isAbortSignalLike(value) {
  try {
    return value !== null && typeof value === 'object'
      && typeof value.aborted === 'boolean'
      && typeof value.addEventListener === 'function'
      && typeof value.removeEventListener === 'function';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Plan assembly (no runner call, no callback invocation; the only fs work
// is the read-only frozen-baseline resolution inside the default callbacks)
// ---------------------------------------------------------------------------

/**
 * Assemble flat M387 runner options for the in-process M2 formal window launch.
 * Pure planning: never calls the runner, probes, drivers or clock; with
 * default callbacks it resolves the frozen probeBaseline read-only (asset
 * path resolution + baseline JSON read) — no file writes, locks or browser.
 *
 * @param {object} [options]
 * @returns {Promise<object>} { ok, errors, warnings, notes, runnerOptions, runnerFn, summary }
 */
export async function buildM2FormalWindowLaunchPlan(options = {}) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const pushError = (code, errorPath, message, details) => {
    const entry = {
      source: M2_FORMAL_WINDOW_LAUNCH_TOOL,
      stage: 'preflight',
      code,
      path: errorPath === undefined || errorPath === '' ? '$' : errorPath,
      message,
    };
    if (details !== undefined) entry.details = details;
    errors.push(entry);
  };

  let raw = {};
  if (options === undefined) raw = {};
  else if (isPlainObject(options)) raw = options;
  else {
    pushError('invalid-options', '$', `launcher options 必须为普通对象（收到 ${describe(options)}）`);
    raw = null;
  }

  const summary = {
    inProcess: true,
    wrapperNested: false,
    dryRun: true,
    lock: {
      target: { teamDir: null, lockPath: null, slotsDir: null, explicit: false },
      conflict: false,
      callbacksSource: null,
      probeBaselineProvided: false,
      probeBaselineSource: null,
    },
    drivers: { source: 'none', provided: false },
    windowOutcome: {
      source: 'none', provided: false, kind: 'none', fields: [], missing: [], complete: null, errors: [],
    },
    runnerPlan: null,
  };

  const fail = () => ({
    ok: false,
    errors,
    warnings,
    notes,
    runnerOptions: null,
    runnerFn: null,
    summary,
  });

  if (raw === null) return fail();

  let keys = [];
  try {
    keys = Object.keys(raw);
  } catch (error) {
    pushError('invalid-options', '$', `options 键无法枚举：${safeErrorMessage(error)}`);
    return fail();
  }
  for (const key of keys) {
    if (FORBIDDEN_LAUNCH_KEYS.includes(key)) {
      pushError('threshold-override-rejected', key, `options.${key} 被拒绝：M2 硬门阈值/窗口策略/窗口声明锁定，不接受任何覆盖（硬门零放宽）`);
    } else if (!ALLOWED_LAUNCH_KEYS.includes(key)) {
      pushError('unexpected-option', key, `未知 options 字段 ${key}（只接受 ${ALLOWED_LAUNCH_KEYS.join(', ')}）`);
    }
  }

  // ---- dryRun (default true: plan only, no invocation / no writes) ----
  let dryRun = M2_FORMAL_WINDOW_LAUNCH_DEFAULTS.dryRun;
  const dryField = readOwn(raw, 'dryRun');
  if (dryField.present && dryField.value !== undefined) {
    if (dryField.unreadable || typeof dryField.value !== 'boolean') {
      pushError('invalid-option', 'dryRun', `dryRun 必须为布尔值（收到 ${describe(dryField.value)}）`);
    } else {
      dryRun = dryField.value;
    }
  }

  // ---- lock target (explicit; conflicting targets rejected up-front) ----
  summary.dryRun = dryRun;
  const teamDirField = readOwn(raw, 'teamDir');
  const lockPathField = readOwn(raw, 'lockPath');
  const slotsDirField = readOwn(raw, 'slotsDir');
  const hasTeamDir = teamDirField.present && teamDirField.value !== undefined;
  const hasLockPath = lockPathField.present && lockPathField.value !== undefined;
  const hasSlotsDir = slotsDirField.present && slotsDirField.value !== undefined;
  if (hasTeamDir && (hasLockPath || hasSlotsDir)) {
    summary.lock.conflict = true;
    pushError(
      'lock-target-conflict',
      hasLockPath ? 'lockPath' : 'slotsDir',
      'teamDir 与 lockPath/slotsDir 只能提供其一（拒绝矛盾锁目标，绝不创建第二个 chrome.lock）',
    );
  }
  for (const [key, field, present] of [
    ['teamDir', teamDirField, hasTeamDir],
    ['lockPath', lockPathField, hasLockPath],
    ['slotsDir', slotsDirField, hasSlotsDir],
  ]) {
    if (!present) continue;
    if (field.unreadable || typeof field.value !== 'string' || field.value.trim().length === 0) {
      pushError('invalid-option', key, `${key} 必须为非空字符串路径（收到 ${typeof field.value === 'string' ? 'empty' : describe(field.value)}）`);
    }
  }
  if (!summary.lock.conflict) {
    const resolvedTeamDir = hasTeamDir && typeof teamDirField.value === 'string' ? path.resolve(teamDirField.value) : null;
    const resolvedLockPath = hasLockPath && typeof lockPathField.value === 'string'
      ? path.resolve(lockPathField.value)
      : (resolvedTeamDir ? path.join(resolvedTeamDir, 'chrome.lock') : null);
    const resolvedSlotsDir = hasSlotsDir && typeof slotsDirField.value === 'string'
      ? path.resolve(slotsDirField.value)
      : (resolvedTeamDir ? path.join(resolvedTeamDir, 'slots') : null);
    summary.lock.target = {
      teamDir: resolvedTeamDir || (resolvedLockPath ? path.dirname(resolvedLockPath) : null),
      lockPath: resolvedLockPath,
      slotsDir: resolvedSlotsDir,
      explicit: Boolean(resolvedTeamDir) || Boolean(resolvedLockPath && resolvedSlotsDir),
    };
  }

  // ---- pass-through runner scalar options ----
  const runnerOptions = { dryRun };
  for (const key of ['windowId', 'phaseTimeoutMs', 'generatedAt']) {
    const field = readOwn(raw, key);
    if (field.present && field.value !== undefined) {
      if (field.unreadable) pushError('invalid-option', key, `${key} 无法读取：${field.error}`);
      else runnerOptions[key] = field.value;
    }
  }
  if (!summary.lock.conflict) {
    if (hasTeamDir && teamDirField.present && typeof teamDirField.value === 'string') runnerOptions.teamDir = teamDirField.value;
    if (hasLockPath && lockPathField.present && typeof lockPathField.value === 'string') runnerOptions.lockPath = lockPathField.value;
    if (hasSlotsDir && slotsDirField.present && typeof slotsDirField.value === 'string') runnerOptions.slotsDir = slotsDirField.value;
  }

  // ---- lock pass-through options (flattened onto the M387 runner options) ----
  const lockOptions = {};
  const lockField = readOwn(raw, 'lock');
  if (lockField.present && lockField.value !== undefined) {
    if (lockField.unreadable || !isPlainObject(lockField.value)) {
      pushError('invalid-option', 'lock', `lock 必须为普通对象（收到 ${describe(lockField.value)}）`);
    } else {
      let lockKeys = [];
      try {
        lockKeys = Object.keys(lockField.value);
      } catch (error) {
        pushError('invalid-option', 'lock', `lock 键无法枚举：${safeErrorMessage(error)}`);
      }
      for (const key of lockKeys) {
        if (FORBIDDEN_LAUNCH_KEYS.includes(key) || key === 'runInWindow') {
          pushError('threshold-override-rejected', `lock.${key}`, `lock.${key} 被拒绝：阈值/窗口策略/outerMeta/窗内回调不接受调用方经 lock 注入`);
        } else if (LOCK_RESERVED_KEYS.includes(key)) {
          pushError('reserved-lock-option', `lock.${key}`, `lock.${key} 由 launcher 装配（请使用顶层路径、callbacks、drivers 或 windowOutcome）`);
        } else if (!LOCK_PASS_THROUGH_KEYS.includes(key)) {
          pushError('unexpected-lock-option', `lock.${key}`, `未知 lock 选项 lock.${key}（只接受 ${LOCK_PASS_THROUGH_KEYS.join(', ')}）`);
        } else {
          const field = readOwn(lockField.value, key);
          if (!field.present || field.unreadable) {
            pushError('invalid-option', `lock.${key}`, `lock.${key} 无法读取`);
          } else if (field.value !== undefined) {
            lockOptions[key] = field.value;
          }
        }
      }
    }
  }

  // ---- lock callbacks (wrapper tooling defaults + injected overrides) ----
  const callbackOptions = {};
  for (const key of ['probeBaseline', 'baselineJsonPath', 'baselineReader', 'readFile', 'resolveAssetPath',
    'typoraRoot', 'probeMethod', 'hostLoadWindowMs', 'rootPid', 'includeOuterProbe']) {
    const field = readOwn(raw, key);
    if (!field.present || field.value === undefined) continue;
    if (field.unreadable) {
      pushError('invalid-option', key, `${key} 无法读取：${field.error}`);
      continue;
    }
    callbackOptions[key] = field.value;
  }
  if (callbackOptions.rootPid === undefined && lockOptions.rootPid !== undefined) {
    callbackOptions.rootPid = lockOptions.rootPid;
  }
  const topLevelRootPid = isPositiveInt(callbackOptions.rootPid) ? callbackOptions.rootPid : null;
  const callbacksField = readOwn(raw, 'callbacks');
  if (callbacksField.present && callbacksField.value !== undefined) {
    if (callbacksField.unreadable || !isPlainObject(callbacksField.value)) {
      pushError('invalid-option', 'callbacks', `callbacks 必须为普通对象（收到 ${describe(callbacksField.value)}）`);
    } else {
      let cbKeys = [];
      try {
        cbKeys = Object.keys(callbacksField.value);
      } catch (error) {
        pushError('invalid-option', 'callbacks', `callbacks 键无法枚举：${safeErrorMessage(error)}`);
      }
      for (const key of cbKeys) {
        if (!CALLBACK_KEYS.includes(key)) {
          pushError('unexpected-callback-option', `callbacks.${key}`, `未知 callbacks 字段 ${key}（只接受 ${CALLBACK_KEYS.join(', ')}）`);
          continue;
        }
        const field = readOwn(callbacksField.value, key);
        if (!field.present || field.unreadable) {
          pushError('invalid-option', `callbacks.${key}`, `callbacks.${key} 无法读取`);
          continue;
        }
        if (field.value === undefined) continue;
        if (['probeChrome', 'runProbes', 'runHostLoad'].includes(key) && typeof field.value !== 'function') {
          pushError('invalid-option', `callbacks.${key}`, `callbacks.${key} 必须为函数`);
          continue;
        }
        if (key === 'runOuterProbe' && field.value !== null && typeof field.value !== 'function') {
          pushError('invalid-option', 'callbacks.runOuterProbe', 'callbacks.runOuterProbe 必须为函数或 null（null 表示禁用外层 CPU 探针）');
          continue;
        }
        if (key === 'probeBaseline' && !isPositiveFinite(field.value)) {
          pushError('invalid-option', 'callbacks.probeBaseline', `callbacks.probeBaseline 必须为正有限数值（收到 ${describe(field.value)}）`);
          continue;
        }
        if (key === 'probeBaseline' && callbackOptions.probeBaseline !== undefined) {
          pushError('duplicate-option', 'probeBaseline', 'probeBaseline 同时在顶层与 callbacks 内提供（只能提供其一）');
          continue;
        }
        callbackOptions[key] = field.value;
      }
    }
  }

  // ---- drivers / runner input ----
  const driverSourceFields = [];
  for (const key of ['drivers', 'driverDeps', 'runnerInput', 'input']) {
    const field = readOwn(raw, key);
    if (field.present && field.value !== undefined) driverSourceFields.push({ key, field });
  }
  if (driverSourceFields.length > 1) {
    pushError(
      'duplicate-driver-source',
      driverSourceFields[1].key,
      `drivers / driverDeps / runnerInput / input 只能提供其一（收到 ${driverSourceFields.map((f) => f.key).join(', ')}）`,
    );
  }

  let resolvedDrivers = null;
  let driversProvided = false;
  let driversSource = 'none';
  let driversDepsSummary = null;
  const outcomeSources = [];

  const rejectDriverDepsOuterMeta = (value, label) => {
    if (!isPlainObject(value)) return false;
    for (const key of OUTER_META_KEYS) {
      const field = readOwn(value, key);
      if (field.present && field.value !== undefined) {
        pushError(
          'outermeta-injection-rejected',
          `${label}.${key}`,
          `${label}.${key} 被拒绝：M387 的 outerMeta 只能由 M378 锁协议驱动产出（readOuterMeta 永不被调用），禁止调用方注入窗口元数据`,
        );
        return true;
      }
    }
    return false;
  };

  const resolveDriverDeps = (value, label) => {
    if (!isPlainObject(value)) {
      pushError('invalid-option', label, `${label} 必须为普通对象（收到 ${describe(value)}）`);
      return null;
    }
    if (rejectDriverDepsOuterMeta(value, label)) return null;
    try {
      return createM2FormalWindowDrivers(value);
    } catch (error) {
      pushError('invalid-driver-deps', label, `createM2FormalWindowDrivers 拒绝 ${label}：${safeErrorMessage(error)}`, {
        errorCode: error && typeof error.code === 'string' ? error.code : null,
      });
      return null;
    }
  };

  if (driverSourceFields.length === 1) {
    const { key, field } = driverSourceFields[0];
    if (field.unreadable) {
      pushError('invalid-option', key, `${key} 无法读取：${field.error}`);
    } else if (key === 'drivers') {
      if (!isPlainObject(field.value)) {
        pushError('invalid-option', 'drivers', `drivers 必须为普通对象（六驱动映射，收到 ${describe(field.value)}）`);
      } else {
        resolvedDrivers = field.value;
        driversProvided = true;
        driversSource = 'drivers';
      }
    } else if (key === 'driverDeps') {
      const drivers = resolveDriverDeps(field.value, 'driverDeps');
      if (drivers !== null) {
        resolvedDrivers = drivers;
        driversProvided = true;
        driversSource = 'driverDeps';
      }
    } else if (key === 'runnerInput') {
      if (!isPlainObject(field.value)) {
        pushError('invalid-option', 'runnerInput', `runnerInput 必须为普通对象（收到 ${describe(field.value)}）`);
      } else {
        let riKeys = [];
        try {
          riKeys = Object.keys(field.value);
        } catch (error) {
          pushError('invalid-option', 'runnerInput', `runnerInput 键无法枚举：${safeErrorMessage(error)}`);
        }
        for (const riKey of riKeys) {
          if (OUTER_META_KEYS.includes(riKey)) {
            pushError('outermeta-injection-rejected', `runnerInput.${riKey}`, `runnerInput.${riKey} 被拒绝：M387 的 outerMeta 只能由 M378 锁协议驱动产出`);
          } else if (!RUNNER_INPUT_KEYS.includes(riKey)) {
            pushError('unexpected-field', `runnerInput.${riKey}`, `runnerInput 未知字段 ${riKey}（只接受 ${RUNNER_INPUT_KEYS.join(', ')}）`);
          }
        }
        const riDriversField = readOwn(field.value, 'drivers');
        const riDepsField = readOwn(field.value, 'driverDeps');
        const riOutcomeField = readOwn(field.value, 'windowOutcome');
        const hasDrivers = riDriversField.present && riDriversField.value !== undefined;
        const hasDeps = riDepsField.present && riDepsField.value !== undefined;
        if (hasDrivers && hasDeps) {
          pushError('duplicate-driver-source', 'runnerInput', 'runnerInput.drivers 与 runnerInput.driverDeps 只能提供其一');
        } else if (hasDrivers) {
          if (riDriversField.unreadable || !isPlainObject(riDriversField.value)) {
            pushError('invalid-option', 'runnerInput.drivers', 'runnerInput.drivers 必须为普通对象');
          } else {
            resolvedDrivers = riDriversField.value;
            driversProvided = true;
            driversSource = 'runnerInput';
          }
        } else if (hasDeps) {
          if (riDepsField.unreadable) {
            pushError('invalid-option', 'runnerInput.driverDeps', `runnerInput.driverDeps 无法读取：${riDepsField.error}`);
          } else {
            const drivers = resolveDriverDeps(riDepsField.value, 'runnerInput.driverDeps');
            if (drivers !== null) {
              resolvedDrivers = drivers;
              driversProvided = true;
              driversSource = 'runnerInput';
            }
          }
        }
        if (riOutcomeField.present && riOutcomeField.value !== undefined) {
          if (riOutcomeField.unreadable) {
            pushError('invalid-option', 'runnerInput.windowOutcome', `runnerInput.windowOutcome 无法读取：${riOutcomeField.error}`);
          } else {
            outcomeSources.push({ source: 'runnerInput', kind: 'explicit', value: riOutcomeField.value });
          }
        }
      }
    } else if (key === 'input') {
      if (!isPlainObject(field.value)) {
        pushError('invalid-option', 'input', `input 必须为普通对象（收到 ${describe(field.value)}）`);
      } else {
        for (const omKey of OUTER_META_KEYS) {
          const omField = readOwn(field.value, omKey);
          if (omField.present && omField.value !== undefined) {
            pushError('outermeta-injection-rejected', `input.${omKey}`, `input.${omKey} 被拒绝：M387 的 outerMeta 只能由 M378 锁协议驱动产出`);
          }
        }
        const built = buildM2FormalWindowRunnerInput(field.value);
        if (!built.ok) {
          for (const e of built.errors) {
            pushError(
              'invalid-runner-input',
              `input.${e.path === '$' ? '' : `${e.path}`}`.replace(/\.$/, ''),
              e.message,
              { errors: built.errors },
            );
          }
        } else {
          for (const w of built.warnings) {
            if (typeof w === 'string' && w.length > 0 && !warnings.includes(w)) warnings.push(w);
          }
          resolvedDrivers = built.runnerInput.drivers;
          driversProvided = true;
          driversSource = 'input';
          driversDepsSummary = built.summary.deps;
          if (built.runnerInput.windowOutcome !== undefined) {
            outcomeSources.push({
              source: 'input',
              kind: 'facts',
              value: built.runnerInput.windowOutcome,
              summary: built.summary.outcome,
            });
          }
        }
      }
    }
  }
  summary.drivers = {
    source: driversSource,
    provided: driversProvided,
    ...(driversDepsSummary ? { deps: driversDepsSummary } : {}),
  };

  // ---- windowOutcome (explicit / outcomeFacts / runnerInput / input) ----
  const winOutcomeField = readOwn(raw, 'windowOutcome');
  const hasWinOutcome = winOutcomeField.present && winOutcomeField.value !== undefined;
  const outcomeFactsField = readOwn(raw, 'outcomeFacts');
  const hasOutcomeFacts = outcomeFactsField.present && outcomeFactsField.value !== undefined;
  if (hasWinOutcome) {
    if (winOutcomeField.unreadable) {
      pushError('invalid-option', 'windowOutcome', `windowOutcome 无法读取：${winOutcomeField.error}`);
    } else {
      outcomeSources.push({ source: 'windowOutcome', kind: 'explicit', value: winOutcomeField.value });
    }
  }
  if (hasOutcomeFacts) {
    if (outcomeFactsField.unreadable) {
      pushError('invalid-option', 'outcomeFacts', `outcomeFacts 无法读取：${outcomeFactsField.error}`);
    } else {
      outcomeSources.push({ source: 'outcomeFacts', kind: 'facts', value: outcomeFactsField.value });
    }
  }
  if (outcomeSources.length > 1) {
    pushError(
      'duplicate-outcome-source',
      'windowOutcome',
      'windowOutcome / outcomeFacts / runnerInput.windowOutcome / input.outcomeFacts 只能提供其一（拒绝矛盾窗口结果来源）',
    );
  }

  let outcomeForRunner = null; // { kind: 'function'|'object', value } or null
  if (outcomeSources.length === 1) {
    const entry = outcomeSources[0];
    const value = entry.value;
    if (entry.kind === 'explicit' && typeof value === 'function') {
      outcomeForRunner = { kind: 'function', value };
      summary.windowOutcome = {
        source: entry.source, provided: true, kind: 'function', fields: [], missing: [], complete: null, errors: [],
      };
    } else {
      let aggregated;
      if (entry.kind === 'facts' && entry.summary !== undefined) {
        aggregated = {
          ok: true,
          complete: entry.summary.complete === true,
          present: Array.isArray(entry.summary.present) ? entry.summary.present.slice() : [],
          missing: Array.isArray(entry.summary.missing) ? entry.summary.missing.slice() : [],
          errors: [],
          windowOutcome: value,
        };
      } else {
        aggregated = aggregateM2FormalWindowOutcome(value);
      }
      if (aggregated.errors.length > 0) {
        pushError(
          'invalid-outcome-facts',
          entry.source === 'windowOutcome' ? 'windowOutcome' : entry.source,
          `${entry.source} 含非法值（拒绝把未验证结果送入正式窗）：${aggregated.errors[0].message}`,
          { errors: aggregated.errors },
        );
      } else {
        const fields = entry.source === 'windowOutcome'
          ? (isPlainObject(value) ? Object.keys(value).sort() : [])
          : aggregated.present.slice();
        summary.windowOutcome = {
          source: entry.source,
          provided: true,
          kind: entry.source === 'windowOutcome' ? 'object' : 'facts',
          fields,
          missing: aggregated.missing.slice(),
          complete: aggregated.complete,
          errors: [],
        };
        if (aggregated.missing.length > 0 && !warnings.some((w) => typeof w === 'string' && w.includes('缺少字段'))) {
          warnings.push(`${entry.source} 缺少字段（M387/M378 将保持 null/false 或缺失，窗口 fail-closed）：${aggregated.missing.join(', ')}`);
        }
        if (isPlainObject(aggregated.windowOutcome)) {
          outcomeForRunner = { kind: 'object', value: aggregated.windowOutcome };
        }
      }
    }
  } else if (outcomeSources.length === 0) {
    summary.windowOutcome = {
      source: 'none', provided: false, kind: 'none', fields: [], missing: [], complete: null, errors: [],
    };
  }

  // ---- signal / runnerFn ----
  const signalField = readOwn(raw, 'signal');
  if (signalField.present && signalField.value !== undefined) {
    if (signalField.unreadable || !isAbortSignalLike(signalField.value)) {
      pushError('invalid-option', 'signal', 'signal 必须为 AbortSignal 兼容对象（aborted + addEventListener/removeEventListener）');
    } else {
      runnerOptions.signal = signalField.value;
    }
  }
  let runnerFn = runM2FormalWindowEndToEnd;
  const runnerFnField = readOwn(raw, 'runnerFn');
  if (runnerFnField.present && runnerFnField.value !== undefined) {
    if (runnerFnField.unreadable || typeof runnerFnField.value !== 'function') {
      pushError('invalid-option', 'runnerFn', `runnerFn 必须为函数（收到 ${describe(runnerFnField.value)}）`);
    } else {
      runnerFn = runnerFnField.value;
    }
  }

  if (errors.length > 0) return fail();

  // ---- assemble real lock callbacks (never invoked here) ----
  let callbacks = null;
  let callbackSources = null;
  const created = await createM2FormalLockCallbacks(callbackOptions);
  if (!created.ok) {
    for (const e of created.errors) {
      pushError('lock-callbacks-invalid', e.path === undefined ? 'callbacks' : `callbacks.${e.path}`, e.message, { errors: created.errors });
    }
    summary.lock.callbacksSource = created.sources;
    return fail();
  }
  callbacks = created.callbacks;
  callbackSources = created.sources;
  if (!isPlainObject(callbacks)
    || typeof callbacks.probeChrome !== 'function'
    || typeof callbacks.runProbes !== 'function'
    || typeof callbacks.runHostLoad !== 'function'
    || !isPositiveFinite(callbacks.probeBaseline)) {
    pushError('lock-callbacks-invalid', 'callbacks', '锁回调装配失败（缺 probeChrome/runProbes/runHostLoad/probeBaseline；fail-closed）');
    return fail();
  }

  // ---- flatten lock callbacks + pass-through lock options onto M387 options ----
  for (const [key, value] of Object.entries(lockOptions)) runnerOptions[key] = value;
  runnerOptions.probeChrome = callbacks.probeChrome;
  runnerOptions.runProbes = callbacks.runProbes;
  runnerOptions.runHostLoad = callbacks.runHostLoad;
  if (callbacks.runOuterProbe !== undefined) runnerOptions.runOuterProbe = callbacks.runOuterProbe;
  runnerOptions.probeBaseline = callbacks.probeBaseline;
  if (runnerOptions.token === undefined) runnerOptions.token = crypto.randomBytes(16).toString('hex');
  if (runnerOptions.owner === undefined) runnerOptions.owner = M2_FORMAL_WINDOW_LAUNCH_DEFAULTS.owner;
  if (runnerOptions.task === undefined) runnerOptions.task = M2_FORMAL_WINDOW_LAUNCH_DEFAULTS.task;
  if (runnerOptions.rootPid === undefined && topLevelRootPid !== null) runnerOptions.rootPid = topLevelRootPid;

  if (driversProvided) runnerOptions.drivers = resolvedDrivers;

  if (outcomeForRunner !== null) {
    if (outcomeForRunner.kind === 'function') {
      runnerOptions.windowTelemetry = outcomeForRunner.value;
    } else {
      const mapped = toM2FormalRunnerOutcomeOptions(outcomeForRunner.value);
      if (mapped.windowTelemetry !== undefined) runnerOptions.windowTelemetry = mapped.windowTelemetry;
      if (mapped.sampleCounts !== undefined) runnerOptions.sampleCounts = mapped.sampleCounts;
    }
  }

  summary.lock.callbacksSource = callbackSources;
  summary.lock.probeBaselineProvided = isPositiveFinite(callbacks.probeBaseline);
  summary.lock.probeBaselineSource = callbackSources ? callbackSources.probeBaseline : null;

  // ---- cross-check assembled options with the runner's own dry-run plan ----
  let runnerPlan = null;
  try {
    runnerPlan = buildM2FormalWindowRunPlan(runnerOptions);
  } catch (error) {
    pushError('runner-plan-threw', '$', `M387 buildM2FormalWindowRunPlan 抛错：${safeErrorMessage(error)}`);
    return fail();
  }
  if (runnerPlan && Array.isArray(runnerPlan.errors)) {
    for (const e of runnerPlan.errors) {
      pushError(
        typeof e.code === 'string' && e.code.length > 0 ? e.code : 'invalid-option',
        typeof e.path === 'string' ? e.path : '$',
        `runner plan 拒绝：${typeof e.message === 'string' ? e.message : 'unknown error'}`,
      );
    }
  }
  if (runnerPlan && Array.isArray(runnerPlan.warnings)) {
    for (const w of runnerPlan.warnings) {
      if (typeof w === 'string' && w.length > 0 && !warnings.includes(w)) warnings.push(w);
    }
  }
  if (errors.length > 0) return fail();

  summary.runnerPlan = {
    ok: runnerPlan ? runnerPlan.ok === true : false,
    ready: runnerPlan ? runnerPlan.ready === true : false,
    mode: runnerPlan && typeof runnerPlan.mode === 'string' ? runnerPlan.mode : null,
    phaseTimeoutMs: runnerPlan && typeof runnerPlan.phaseTimeoutMs === 'number' ? runnerPlan.phaseTimeoutMs : null,
    missingDrivers: runnerPlan && runnerPlan.drivers && Array.isArray(runnerPlan.drivers.missing)
      ? runnerPlan.drivers.missing.slice()
      : [],
    missing: runnerPlan && runnerPlan.readiness && Array.isArray(runnerPlan.readiness.missing)
      ? runnerPlan.readiness.missing.map((item) => ({ code: item.code, path: item.path }))
      : [],
  };

  notes.push('in-process launcher：锁、探针、六驱动与 outerMeta 裁决全部由 M387/M378/M360 执行；不嵌套 wrapper，不写文件，不启动浏览器');
  if (dryRun) notes.push('dry-run：仅组装计划；未调用任何回调/驱动/探针/时钟且未写文件（唯一可能的 fs 访问是默认锁回调内只读冻结基线 JSON 解析）');

  return {
    ok: true,
    errors,
    warnings,
    notes,
    runnerOptions,
    runnerFn,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Launch runner
// ---------------------------------------------------------------------------

function makeLaunchResult(patch) {
  return deepFreeze({
    schemaVersion: M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
    kind: M2_FORMAL_WINDOW_LAUNCH_KIND,
    tool: M2_FORMAL_WINDOW_LAUNCH_TOOL,
    dryRun: true,
    executed: false,
    stage: 'preflight',
    ok: false,
    windowValid: false,
    formalPass: false,
    exitCode: M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
    inProcess: true,
    wrapperNested: false,
    lock: null,
    drivers: null,
    windowOutcome: null,
    runnerPlan: null,
    runner: null,
    errors: [],
    warnings: [],
    notes: [],
    ...patch,
  });
}

/**
 * Run the M2 formal window in-process via M387 with assembled lock callbacks,
 * M2 drivers binding and windowOutcome aggregation. Defaults to dry-run (plan
 * only). Never launches a browser, never creates a lock itself, never writes
 * files.
 *
 * @param {object} [options]
 * @returns {Promise<object>} deeply frozen launch envelope
 */
export async function runM2FormalWindowLaunch(options = {}) {
  const plan = await buildM2FormalWindowLaunchPlan(options);
  const basePatch = {
    dryRun: plan.summary && typeof plan.summary.dryRun === 'boolean' ? plan.summary.dryRun : true,
    lock: plan.summary ? plan.summary.lock : null,
    drivers: plan.summary ? plan.summary.drivers : null,
    windowOutcome: plan.summary ? plan.summary.windowOutcome : null,
    runnerPlan: plan.summary ? plan.summary.runnerPlan : null,
    warnings: plan.warnings.slice(),
  };

  if (!plan.ok) {
    return makeLaunchResult({
      ...basePatch,
      dryRun: basePatch.dryRun,
      executed: false,
      stage: 'preflight',
      ok: false,
      windowValid: false,
      formalPass: false,
      exitCode: M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
      errors: plan.errors.map((e) => ({ ...e })),
      notes: ['launcher preflight 失败：未调用 runner/锁回调/驱动/探针，未创建锁、未启动浏览器、未写文件'],
    });
  }

  let runnerResult = null;
  try {
    runnerResult = await plan.runnerFn(plan.runnerOptions);
  } catch (error) {
    return makeLaunchResult({
      ...basePatch,
      stage: 'runner',
      ok: false,
      exitCode: M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
      errors: [{
        source: M2_FORMAL_WINDOW_LAUNCH_TOOL,
        stage: 'runner',
        code: 'runner-threw',
        path: '$',
        message: `M387 runner 抛错：${safeErrorMessage(error)}`,
      }],
      notes: ['in-process runner 抛错：fail-closed，未采信任何窗口结果'],
    });
  }

  if (!isPlainObject(runnerResult)) {
    return makeLaunchResult({
      ...basePatch,
      stage: 'runner',
      ok: false,
      exitCode: M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
      errors: [{
        source: M2_FORMAL_WINDOW_LAUNCH_TOOL,
        stage: 'runner',
        code: 'runner-invalid-result',
        path: '$',
        message: `M387 runner 返回值必须为普通对象（收到 ${describe(runnerResult)}）`,
      }],
    });
  }

  const validExit = runnerResult.exitCode === M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.PASS
    || runnerResult.exitCode === M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.EVALUATOR_REJECT
    || runnerResult.exitCode === M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR;
  if (!validExit) {
    return makeLaunchResult({
      ...basePatch,
      stage: typeof runnerResult.stage === 'string' ? runnerResult.stage : 'runner',
      ok: false,
      exitCode: M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
      errors: [{
        source: M2_FORMAL_WINDOW_LAUNCH_TOOL,
        stage: 'runner',
        code: 'runner-invalid-result',
        path: 'exitCode',
        message: `M387 runner exitCode 必须为 0/1/2（收到 ${describe(runnerResult.exitCode)}）`,
      }],
      notes: ['runner 返回值 exitCode 非法：fail-closed，不采信任何窗口结果'],
    });
  }

  const runnerErrors = Array.isArray(runnerResult.errors) ? runnerResult.errors.slice() : [];
  const runnerWarnings = Array.isArray(runnerResult.warnings) ? runnerResult.warnings.slice() : [];
  return makeLaunchResult({
    dryRun: runnerResult.dryRun === true,
    executed: runnerResult.executed === true,
    stage: typeof runnerResult.stage === 'string' ? runnerResult.stage : 'runner',
    ok: runnerResult.ok === true,
    windowValid: runnerResult.windowValid === true,
    formalPass: runnerResult.formalPass === true,
    exitCode: runnerResult.exitCode,
    lock: plan.summary.lock,
    drivers: plan.summary.drivers,
    windowOutcome: plan.summary.windowOutcome,
    runnerPlan: plan.summary.runnerPlan,
    runner: runnerResult,
    errors: runnerErrors,
    warnings: plan.warnings.concat(runnerWarnings),
    notes: [
      ...plan.notes,
      'in-process launcher 已调用 M387 runM2FormalWindowEndToEnd；锁协议/驱动/outerMeta 裁决全部在 runner 内完成',
      '本 envelope 的 ok/windowValid/formalPass/exitCode 镜像 runner 结果；完整产物见 runner 字段',
    ],
  });
}

export const M2_FORMAL_WINDOW_LAUNCH = Object.freeze({
  schemaVersion: M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
  kind: M2_FORMAL_WINDOW_LAUNCH_KIND,
  tool: M2_FORMAL_WINDOW_LAUNCH_TOOL,
  exitCodes: M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  defaults: M2_FORMAL_WINDOW_LAUNCH_DEFAULTS,
  allowedKeys: ALLOWED_LAUNCH_KEYS,
  forbiddenKeys: FORBIDDEN_LAUNCH_KEYS,
  callbackKeys: CALLBACK_KEYS,
  lockPassThroughKeys: LOCK_PASS_THROUGH_KEYS,
  lockReservedKeys: LOCK_RESERVED_KEYS,
});
