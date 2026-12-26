// M421: in-process launcher for the M1 formal single window
// (audit-m1-formal-window-launch/1).
//
// Why this module exists (M418 readiness G2-G6):
//   M388 (tools/m1/formal-window-run.mjs) owns the end-to-end single-window
//   chain (M369 12 phases + M378 lock protocol + M347/M1 producer/evaluator),
//   but its CLI cannot inject lock.probeChrome / runProbes / runHostLoad /
//   runOuterProbe / probeBaseline. The M238 wrapper (tools/bench-baseline/
//   wrapper.mjs) has its own .team/chrome.lock and must NOT be nested inside
//   M378. This launcher drives M388 IN-PROCESS and assembles everything the
//   runner needs before a single lock is touched:
//
//     - explicit lock target (teamDir OR lockPath + slotsDir; conflicting
//       targets are rejected up-front with lock-target-conflict so two lock
//       paths can never be created); never defaults to a real .team/ dir;
//     - lock callbacks from M421 formal-window-lock-callbacks.mjs (reusing
//       wrapper tooling: probeChrome / runProbes / runHostLoad /
//       runOuterProbe / frozen probeBaseline) or injected fakes for tests;
//     - seven-arm driver binding via M421 formal-window-drivers-module.mjs
//       (input config -> M373 driverDeps) or direct drivers/driverDeps/
//       runnerInput pass-through;
//     - windowOutcome aggregation via M421 formal-window-outcome.mjs (or a
//       direct windowOutcome object/function pass-through);
//     - then calls runM1FormalWindowRunner(runnerOptions) with dryRun=false or
//       dryRun=true (default dry-run: runner/probe/driver invocation stays
//       zero; the frozen probeBaseline credential is resolved read-only —
//       no file writes, locks, browser or clock — when not injected).
//
// What this module is / is not
// ----------------------------
//   - Pure Node; no browser/Playwright/child_process import, never imports or
//     spawns wrapper.mjs, never creates a second lock, never writes files,
//     never touches reports/ and never accepts threshold/window-policy
//     overrides (launcher rejects them; M378/M388 also reject them).
//   - Lock acquisition, probe invocation, driver invocation and outerMeta
//     adjudication all stay owned by M388/M378/M369; the launcher only
//     assembles options and returns the runner result in a launch envelope.
//   - Preflight problems (lock-target conflict, invalid callbacks, invalid
//     input config, malformed outcomeFacts, unknown/forbidden options) return
//     a fail-closed envelope with exitCode=2 and runner=null WITHOUT calling
//     the runner (nothing touched).
//   - Exit codes mirror M388: 0 = dry-run plan valid or window valid + formal
//     pass; 1 = executed run failed closed or evaluator rejected; 2 =
//     usage/config/preflight error.
//
// Entry points:
//   buildM1FormalWindowLaunchPlan(options) -> Promise<plan> (no runner call)
//   runM1FormalWindowLaunch(options)       -> Promise<deeply frozen envelope>

import crypto from 'node:crypto';
import path from 'node:path';

import { runM1FormalWindowRunner, buildM1BootPrewarmDisclosure } from './formal-window-run.mjs';
import { createM1FormalLockCallbacks } from './formal-window-lock-callbacks.mjs';
import { buildM1FormalWindowRunnerInput } from './formal-window-drivers-module.mjs';
import { aggregateM1FormalWindowOutcome } from './formal-window-outcome.mjs';

export const M1_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION = 'audit-m1-formal-window-launch/1';
export const M1_FORMAL_WINDOW_LAUNCH_KIND = 'audit-m1-formal-window-launch';
export const M1_FORMAL_WINDOW_LAUNCH_TOOL = 'audit-m1-formal-window-launch';

export const M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
});

export const M1_FORMAL_WINDOW_LAUNCH_DEFAULTS = Object.freeze({
  dryRun: true,
  owner: 'audit-m1-formal-launcher',
  task: 'M1',
});

const ALLOWED_LAUNCH_KEYS = Object.freeze([
  'dryRun', 'windowId', 'phaseTimeoutMs', 'generatedAt',
  'teamDir', 'lockPath', 'slotsDir',
  'callbacks',
  'probeBaseline', 'baselineJsonPath', 'baselineReader', 'readFile', 'resolveAssetPath',
  'typoraRoot', 'probeMethod', 'hostLoadWindowMs', 'rootPid', 'includeOuterProbe',
  'drivers', 'driverDeps', 'runnerInput', 'input',
  'windowOutcome', 'outcomeFacts',
  'lock', 'lockDriver', 'runnerFn', 'runOfficialGoldenMetrics',
  'bootPrewarm',
]);

const FORBIDDEN_LAUNCH_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta',
  'windowValid', 'exclusiveWindow', 'outerMeta', 'outerMetaPath', 'bundle', 'report', 'verdict',
  'approvals', 'formalPass', 'overallPass',
]);

const CALLBACK_KEYS = Object.freeze([
  'probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe', 'probeBaseline', 'bootPrewarm',
]);

const LOCK_PASS_THROUGH_KEYS = Object.freeze([
  'fs', 'listSlots', 'now', 'sleep', 'setTimeout', 'clearTimeout',
  'token', 'pid', 'owner', 'task', 'quiet', 'probeAggregate',
  'inWindowTimeoutMs', 'runInWindowTimeoutMs',
  'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'prePostDriftThreshold', 'loadMaxPct',
  'drainPollMs', 'pollIntervalMs', 'drainMaxMs', 'maxWaitMs',
  'drainConsecutiveClean', 'drainMinCleanIntervalMs', 'drainMaxRounds',
  'healthPollMs', 'postChromeWaitMs', 'postChromePollMs',
  'loadSamples', 'rootPid', 'onDrainSample',
]);

const LOCK_RESERVED_KEYS = Object.freeze([
  'teamDir', 'lockPath', 'slotsDir',
  'probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe',
  'probeBaseline', 'baselineProbe', 'baselineThroughput',
  'runInWindow', 'windowId',
]);

const RUNNER_INPUT_KEYS = Object.freeze(['driverDeps', 'drivers', 'windowOutcome']);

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

// ---------------------------------------------------------------------------
// Plan assembly (no runner call, no callback invocation; the only fs work
// is the read-only frozen-baseline resolution inside the default callbacks)
// ---------------------------------------------------------------------------

/**
 * Assemble M388 runner options for the in-process M1 formal window launch.
 * Pure planning: never calls the runner, probes, drivers or clock; with
 * default callbacks it resolves the frozen probeBaseline read-only (asset
 * path resolution + baseline JSON read) — no file writes, locks or browser.
 *
 * @param {object} [options]
 * @returns {Promise<object>} { ok, errors, warnings, runnerOptions, runnerFn, summary }
 */
export async function buildM1FormalWindowLaunchPlan(options = {}) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const pushError = (code, errorPath, message, details) => {
    const entry = {
      source: M1_FORMAL_WINDOW_LAUNCH_TOOL,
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
    windowOutcome: { source: 'none', provided: false, fields: [], missing: [], complete: null, errors: [] },
    bootPrewarm: null,
    bootPrewarmSource: 'none',
  };

  const fail = () => ({
    ok: false,
    errors,
    warnings,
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
      pushError('threshold-override-rejected', key, `options.${key} 被拒绝：M1 硬门阈值/窗口策略/窗口声明锁定，不接受任何覆盖（硬门零放宽）`);
    } else if (!ALLOWED_LAUNCH_KEYS.includes(key)) {
      pushError('unexpected-option', key, `未知 options 字段 ${key}（只接受 ${ALLOWED_LAUNCH_KEYS.join(', ')}）`);
    }
  }

  // ---- dryRun (default true: plan only, zero side effects) ----
  let dryRun = M1_FORMAL_WINDOW_LAUNCH_DEFAULTS.dryRun;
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

  // ---- lock pass-through options ----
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
        if (FORBIDDEN_LAUNCH_KEYS.includes(key)
          || ['thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy', 'runInWindow', 'windowId', 'outerMeta'].includes(key)) {
          pushError('threshold-override-rejected', `lock.${key}`, `lock.${key} 被拒绝：阈值/窗口策略/outerMeta/窗内回调不接受调用方经 lock 注入`);
        } else if (LOCK_RESERVED_KEYS.includes(key)) {
          pushError('reserved-lock-option', `lock.${key}`, `lock.${key} 由 launcher 装配（请使用顶层路径、callbacks 或 probeBaseline）`);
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
  // M443: top-level bootPrewarm（分项对象或 provider 函数；与 callbacks.bootPrewarm 互斥）
  let bootPrewarmOptionPresent = false;
  let bootPrewarmOption;
  let bootPrewarmOptionPath = 'bootPrewarm';
  const topBootPrewarmField = readOwn(raw, 'bootPrewarm');
  if (topBootPrewarmField.present && topBootPrewarmField.value !== undefined) {
    if (topBootPrewarmField.unreadable
      || (typeof topBootPrewarmField.value !== 'function' && !isPlainObject(topBootPrewarmField.value))) {
      pushError('invalid-option', 'bootPrewarm', `bootPrewarm 必须为引擎级 boot 分项对象或 provider 函数（收到 ${describe(topBootPrewarmField.value)}）`);
    } else {
      bootPrewarmOptionPresent = true;
      bootPrewarmOption = topBootPrewarmField.value;
    }
  }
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
  if (callbackOptions.rootPid === undefined && isPlainObject(lockOptions) && lockOptions.rootPid !== undefined) {
    callbackOptions.rootPid = lockOptions.rootPid;
  }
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
        if (key === 'bootPrewarm') {
          if (typeof field.value !== 'function' && !isPlainObject(field.value)) {
            pushError('invalid-option', 'callbacks.bootPrewarm', `callbacks.bootPrewarm 必须为引擎级 boot 分项对象或 provider 函数（收到 ${describe(field.value)}）`);
            continue;
          }
          if (bootPrewarmOptionPresent) {
            pushError('duplicate-option', 'bootPrewarm', 'bootPrewarm 同时在顶层与 callbacks 内提供（只能提供其一）');
            continue;
          }
          bootPrewarmOptionPresent = true;
          bootPrewarmOption = field.value;
          bootPrewarmOptionPath = 'callbacks.bootPrewarm';
          continue;
        }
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

  // M443: bootPrewarm 分项校验/披露（对象：预检阶段 fail-closed；provider 函数：dry-run 不调用，execute 在锁外调用）
  let bootPrewarmDisclosure;
  let bootPrewarmSource = 'none';
  if (bootPrewarmOptionPresent) {
    if (typeof bootPrewarmOption === 'function') {
      bootPrewarmSource = 'provider';
      bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(undefined, { source: 'provider', pending: true });
    } else {
      bootPrewarmSource = bootPrewarmOptionPath === 'callbacks.bootPrewarm' ? 'callbacks-option' : 'option';
      bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(bootPrewarmOption, { source: bootPrewarmSource });
      if (!bootPrewarmDisclosure.ok) {
        const first = bootPrewarmDisclosure.errors[0];
        pushError(
          'boot-prewarm-invalid',
          bootPrewarmOptionPath,
          `bootPrewarm 分项非法/缺项（fail-closed，不得伪造成 0）：${first ? `[${first.code}] ${first.message}` : 'invalid'}`,
          { errors: bootPrewarmDisclosure.errors },
        );
      }
    }
  } else {
    bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(undefined, { source: 'none' });
  }
  summary.bootPrewarm = bootPrewarmDisclosure;
  summary.bootPrewarmSource = bootPrewarmSource;

  let callbacks = null;
  let callbackSources = null;
  if (errors.length === 0) {
    const created = await createM1FormalLockCallbacks(callbackOptions);
    if (!created.ok) {
      for (const e of created.errors) {
        pushError('lock-callbacks-invalid', e.path === undefined ? 'callbacks' : `callbacks.${e.path}`, e.message, { errors: created.errors });
      }
    } else {
      callbacks = created.callbacks;
      callbackSources = created.sources;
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
  let runnerDriverInput = null;
  let outcomeSource = 'none';
  let outcomeValue = undefined;
  let outcomeProvided = false;
  let outcomeSummary = { fields: [], missing: [], complete: null, errors: [] };

  if (driverSourceFields.length === 1) {
    const { key, field } = driverSourceFields[0];
    if (field.unreadable) {
      pushError('invalid-option', key, `${key} 无法读取：${field.error}`);
    } else if (key === 'drivers') {
      runnerDriverInput = { drivers: field.value };
      summary.drivers = { source: 'drivers', provided: true };
    } else if (key === 'driverDeps') {
      runnerDriverInput = { driverDeps: field.value };
      summary.drivers = { source: 'driverDeps', provided: true };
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
          if (!RUNNER_INPUT_KEYS.includes(riKey)) {
            pushError('unexpected-field', `runnerInput.${riKey}`, `runnerInput 未知字段 ${riKey}（只接受 ${RUNNER_INPUT_KEYS.join(', ')}）`);
          }
        }
        const hasDrivers = readOwn(field.value, 'drivers').present && field.value.drivers !== undefined;
        const hasDeps = readOwn(field.value, 'driverDeps').present && field.value.driverDeps !== undefined;
        if (hasDrivers && hasDeps) {
          pushError('duplicate-driver-source', 'runnerInput', 'runnerInput.drivers 与 runnerInput.driverDeps 只能提供其一');
        } else {
          runnerDriverInput = {};
          if (hasDrivers) runnerDriverInput.drivers = field.value.drivers;
          if (hasDeps) runnerDriverInput.driverDeps = field.value.driverDeps;
          summary.drivers = { source: 'runnerInput', provided: hasDrivers || hasDeps };
          const riOutcome = readOwn(field.value, 'windowOutcome');
          if (riOutcome.present && riOutcome.value !== undefined) {
            outcomeSource = 'runnerInput';
            outcomeValue = riOutcome.value;
            outcomeProvided = true;
          }
        }
      }
    } else if (key === 'input') {
      if (!isPlainObject(field.value)) {
        pushError('invalid-option', 'input', `input 必须为普通对象（收到 ${describe(field.value)}）`);
      } else {
        const buildOptions = {};
        const metricsField = readOwn(raw, 'runOfficialGoldenMetrics');
        if (metricsField.present && metricsField.value !== undefined) {
          if (metricsField.unreadable || typeof metricsField.value !== 'function') {
            pushError('invalid-option', 'runOfficialGoldenMetrics', 'runOfficialGoldenMetrics 必须为函数');
          } else {
            buildOptions.runOfficialGoldenMetrics = metricsField.value;
          }
        }
        const built = buildM1FormalWindowRunnerInput(field.value, buildOptions);
        if (!built.ok) {
          for (const e of built.errors) {
            pushError('invalid-runner-input', `input.${e.path === '$' ? '' : `${e.path}`}`.replace(/\.$/, ''), e.message, { errors: built.errors });
          }
        } else {
          runnerDriverInput = { driverDeps: built.runnerInput.driverDeps };
          if (built.runnerInput.windowOutcome !== undefined) {
            outcomeSource = 'input';
            outcomeValue = built.runnerInput.windowOutcome;
            outcomeProvided = true;
            outcomeSummary = {
              ...outcomeSummary,
              fields: built.summary.outcome ? built.summary.outcome.present.slice() : [],
              missing: built.summary.outcome ? built.summary.outcome.missing.slice() : [],
              complete: built.summary.outcome ? built.summary.outcome.complete : null,
            };
          }
          summary.drivers = { source: 'input', provided: true, deps: built.summary.deps };
        }
      }
    }
  }

  // ---- windowOutcome (explicit / outcomeFacts / runnerInput) ----
  const winOutcomeField = readOwn(raw, 'windowOutcome');
  const hasWinOutcome = winOutcomeField.present && winOutcomeField.value !== undefined;
  const outcomeFactsField = readOwn(raw, 'outcomeFacts');
  const hasOutcomeFacts = outcomeFactsField.present && outcomeFactsField.value !== undefined;
  const explicitOutcomeSources = (hasWinOutcome ? 1 : 0) + (hasOutcomeFacts ? 1 : 0);
  const duplicateOutcome = explicitOutcomeSources > 1 || (explicitOutcomeSources > 0 && outcomeProvided);
  if (duplicateOutcome) {
    pushError('duplicate-outcome-source', 'windowOutcome', 'windowOutcome / outcomeFacts / runnerInput.windowOutcome / input.outcomeFacts 只能提供其一（拒绝矛盾窗口结果来源）');
  }
  if (!duplicateOutcome && hasWinOutcome) {
    if (winOutcomeField.unreadable) {
      pushError('invalid-option', 'windowOutcome', `windowOutcome 无法读取：${winOutcomeField.error}`);
    } else if (typeof winOutcomeField.value !== 'function' && !isPlainObject(winOutcomeField.value)) {
      pushError('invalid-option', 'windowOutcome', `windowOutcome 必须为普通对象或函数（收到 ${describe(winOutcomeField.value)}）`);
    } else {
      outcomeSource = 'windowOutcome';
      outcomeValue = winOutcomeField.value;
      outcomeProvided = true;
      outcomeSummary = {
        ...outcomeSummary,
        fields: isPlainObject(winOutcomeField.value) ? Object.keys(winOutcomeField.value).sort() : [],
        missing: [],
        complete: null,
      };
    }
  }
  if (!duplicateOutcome && hasOutcomeFacts) {
    if (outcomeFactsField.unreadable) {
      pushError('invalid-option', 'outcomeFacts', `outcomeFacts 无法读取：${outcomeFactsField.error}`);
    } else {
      const aggregated = aggregateM1FormalWindowOutcome(outcomeFactsField.value);
      if (aggregated.errors.length > 0) {
        pushError(
          'invalid-outcome-facts',
          'outcomeFacts',
          `outcomeFacts 含非法值（拒绝把未验证结果送入正式窗）：${aggregated.errors[0].message}`,
          { errors: aggregated.errors },
        );
      } else {
        outcomeSource = 'outcomeFacts';
        outcomeValue = aggregated.windowOutcome;
        outcomeProvided = true;
        outcomeSummary = {
          fields: aggregated.present.slice(),
          missing: aggregated.missing.slice(),
          complete: aggregated.complete,
          errors: [],
        };
        if (aggregated.missing.length > 0) {
          warnings.push(`outcomeFacts 缺少字段（M378 将保持 null/false，窗口 fail-closed）：${aggregated.missing.join(', ')}`);
        }
      }
    }
  }
  if (outcomeSource === 'runnerInput' && outcomeValue !== undefined
    && typeof outcomeValue !== 'function' && !isPlainObject(outcomeValue)) {
    pushError('invalid-option', 'runnerInput.windowOutcome', 'runnerInput.windowOutcome 必须为普通对象或函数');
  }
  summary.windowOutcome = { ...summary.windowOutcome, source: outcomeSource, provided: outcomeProvided, ...outcomeSummary };

  // ---- lockDriver / runnerFn ----
  let lockDriver;
  const lockDriverField = readOwn(raw, 'lockDriver');
  if (lockDriverField.present && lockDriverField.value !== undefined) {
    if (lockDriverField.unreadable || typeof lockDriverField.value !== 'function') {
      pushError('invalid-option', 'lockDriver', `lockDriver 必须为函数（收到 ${describe(lockDriverField.value)}）`);
    } else {
      lockDriver = lockDriverField.value;
    }
  }
  let runnerFn = runM1FormalWindowRunner;
  const runnerFnField = readOwn(raw, 'runnerFn');
  if (runnerFnField.present && runnerFnField.value !== undefined) {
    if (runnerFnField.unreadable || typeof runnerFnField.value !== 'function') {
      pushError('invalid-option', 'runnerFn', `runnerFn 必须为函数（收到 ${describe(runnerFnField.value)}）`);
    } else {
      runnerFn = runnerFnField.value;
    }
  }

  if (errors.length > 0 || callbacks === null) {
    if (errors.length === 0) pushError('lock-callbacks-invalid', 'callbacks', '锁回调装配失败（fail-closed）');
    summary.lock.callbacksSource = callbackSources;
    return fail();
  }

  // ---- assemble lock options ----
  const lock = { ...lockOptions };
  lock.probeChrome = callbacks.probeChrome;
  lock.runProbes = callbacks.runProbes;
  lock.runHostLoad = callbacks.runHostLoad;
  if (callbacks.runOuterProbe !== undefined) lock.runOuterProbe = callbacks.runOuterProbe;
  lock.probeBaseline = callbacks.probeBaseline;
  if (lock.token === undefined) lock.token = crypto.randomBytes(16).toString('hex');
  if (lock.owner === undefined) lock.owner = M1_FORMAL_WINDOW_LAUNCH_DEFAULTS.owner;
  if (lock.task === undefined) lock.task = M1_FORMAL_WINDOW_LAUNCH_DEFAULTS.task;

  summary.lock.callbacksSource = callbackSources;
  summary.lock.probeBaselineProvided = isPositiveFinite(callbacks.probeBaseline);
  summary.lock.probeBaselineSource = callbackSources ? callbackSources.probeBaseline : null;

  runnerOptions.lock = lock;
  if (bootPrewarmOptionPresent) runnerOptions.bootPrewarm = bootPrewarmOption;
  if (lockDriver !== undefined) runnerOptions.lockDriver = lockDriver;
  if (runnerDriverInput !== null) {
    if (runnerDriverInput.drivers !== undefined) runnerOptions.drivers = runnerDriverInput.drivers;
    if (runnerDriverInput.driverDeps !== undefined) runnerOptions.driverDeps = runnerDriverInput.driverDeps;
  }
  if (outcomeProvided) {
    if (outcomeSource === 'input' || outcomeSource === 'runnerInput') {
      // Direct pass-through of the built/supplied runnerInput outcome.
      runnerOptions.windowOutcome = outcomeValue;
    } else {
      runnerOptions.windowOutcome = outcomeValue;
    }
  }

  notes.push('in-process launcher：锁、探针、七臂驱动与 outerMeta 裁决全部由 M388/M378/M369 执行；不嵌套 wrapper.mjs，不写文件，不启动浏览器');
  if (dryRun) notes.push('dry-run：仅组装计划；未调用 runner/回调/驱动/探针/时钟（默认回调仅只读解析冻结 probeBaseline，无写盘/取锁/浏览器）');

  return {
    ok: true,
    errors,
    warnings,
    runnerOptions,
    runnerFn,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Launch runner
// ---------------------------------------------------------------------------

function bootPrewarmLaunchFields(disclosure) {
  if (!isPlainObject(disclosure)) {
    return {
      bootPrewarmMs: null,
      templateLevelWarmupPoints: null,
      wasmInstantiateCallsDuringMountIR: null,
      bootPrewarmSource: 'none',
      bootPrewarm: null,
    };
  }
  const measured = disclosure.measured === true && disclosure.ok === true && disclosure.verified === true;
  const neg = isPlainObject(disclosure.negativeVerification) ? disclosure.negativeVerification : null;
  return {
    bootPrewarmMs: measured && typeof disclosure.bootPrewarmMs === 'number' && Number.isFinite(disclosure.bootPrewarmMs) && disclosure.bootPrewarmMs >= 0
      ? disclosure.bootPrewarmMs
      : null,
    templateLevelWarmupPoints: measured && neg && neg.templateLevelWarmupPoints === 0 ? 0 : null,
    wasmInstantiateCallsDuringMountIR: measured && neg && neg.wasmInstantiateCallsDuringMountIR === 0 ? 0 : null,
    bootPrewarmSource: typeof disclosure.source === 'string' && disclosure.source.length > 0 ? disclosure.source : 'none',
    bootPrewarm: disclosure,
  };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') {
    const out = JSON.stringify(value);
    return out === undefined ? 'undefined' : out;
  }
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function makeLaunchResult(patch) {
  return deepFreeze({
    schemaVersion: M1_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
    kind: M1_FORMAL_WINDOW_LAUNCH_KIND,
    tool: M1_FORMAL_WINDOW_LAUNCH_TOOL,
    dryRun: true,
    executed: false,
    stage: 'preflight',
    ok: false,
    windowValid: false,
    formalPass: false,
    overallPass: false,
    exitCode: M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
    inProcess: true,
    wrapperNested: false,
    lock: null,
    drivers: null,
    windowOutcome: null,
    bootPrewarmMs: null,
    templateLevelWarmupPoints: null,
    wasmInstantiateCallsDuringMountIR: null,
    bootPrewarmSource: 'none',
    bootPrewarm: null,
    runner: null,
    errors: [],
    warnings: [],
    notes: [],
    ...patch,
  });
}

/**
 * Run the M1 formal window in-process via M388 with assembled lock callbacks,
 * seven-arm drivers binding and windowOutcome aggregation. Defaults to
 * dry-run (plan only). Never launches a browser, never creates a lock itself,
 * never writes files.
 *
 * @param {object} [options]
 * @returns {Promise<object>} deeply frozen launch envelope
 */
export async function runM1FormalWindowLaunch(options = {}) {
  const plan = await buildM1FormalWindowLaunchPlan(options);
  const basePatch = {
    dryRun: plan.summary && typeof plan.summary.dryRun === 'boolean' ? plan.summary.dryRun : true,
    lock: plan.summary ? plan.summary.lock : null,
    drivers: plan.summary ? plan.summary.drivers : null,
    windowOutcome: plan.summary ? plan.summary.windowOutcome : null,
    ...bootPrewarmLaunchFields(plan.summary ? plan.summary.bootPrewarm : null),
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
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR,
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
      exitCode: M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.FAIL,
      errors: [{
        source: M1_FORMAL_WINDOW_LAUNCH_TOOL,
        stage: 'runner',
        code: 'runner-threw',
        path: '$',
        message: `runM1FormalWindowRunner 抛错：${safeErrorMessage(error)}`,
      }],
      notes: ['in-process runner 抛错：fail-closed，未采信任何窗口结果'],
    });
  }

  if (!isPlainObject(runnerResult)) {
    return makeLaunchResult({
      ...basePatch,
      stage: 'runner',
      ok: false,
      exitCode: M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.FAIL,
      errors: [{
        source: M1_FORMAL_WINDOW_LAUNCH_TOOL,
        stage: 'runner',
        code: 'runner-invalid-result',
        path: '$',
        message: `runM1FormalWindowRunner 返回值必须为普通对象（收到 ${describe(runnerResult)}）`,
      }],
    });
  }

  const runnerErrors = Array.isArray(runnerResult.errors) ? runnerResult.errors.slice() : [];
  const runnerWarnings = Array.isArray(runnerResult.warnings) ? runnerResult.warnings.slice() : [];
  const dryRun = runnerResult.dryRun === true;

  // M443: bootPrewarmMs 分项与负向核验字段（来自 runner plan.bootPrewarm；报告 disclosure 交叉核对）
  const runnerBootDisclosure = isPlainObject(runnerResult.plan) && isPlainObject(runnerResult.plan.bootPrewarm)
    ? runnerResult.plan.bootPrewarm
    : (plan.summary && isPlainObject(plan.summary.bootPrewarm) ? plan.summary.bootPrewarm : null);
  const runnerBootFields = bootPrewarmLaunchFields(runnerBootDisclosure);
  const reportBoot = isPlainObject(runnerResult.report) && isPlainObject(runnerResult.report.disclosure)
    && isPlainObject(runnerResult.report.disclosure.bootPrewarm)
    ? runnerResult.report.disclosure.bootPrewarm
    : null;
  const measuredBoot = runnerBootFields.bootPrewarm !== null && runnerBootFields.bootPrewarm.measured === true;
  let bootReportConsistent = true;
  if (reportBoot !== null && runnerBootFields.bootPrewarm !== null
    && stableJson(reportBoot) !== stableJson(runnerBootFields.bootPrewarm)) {
    bootReportConsistent = false;
    runnerErrors.push({
      source: M1_FORMAL_WINDOW_LAUNCH_TOOL,
      stage: 'runner',
      code: 'boot-prewarm-report-mismatch',
      path: 'bootPrewarm',
      message: 'runner 报告的 disclosure.bootPrewarm 与 runner.plan.bootPrewarm 不一致（拒绝矛盾 boot 预热披露）',
    });
  } else if (measuredBoot && isPlainObject(runnerResult.report) && reportBoot === null) {
    bootReportConsistent = false;
    runnerErrors.push({
      source: M1_FORMAL_WINDOW_LAUNCH_TOOL,
      stage: 'runner',
      code: 'boot-prewarm-report-missing',
      path: 'bootPrewarm',
      message: '已实测 bootPrewarmMs 但正式窗报告缺少 disclosure.bootPrewarm（§2.4.3 要求写入报告与 manifest）',
    });
  }
  const ok = runnerResult.ok === true && bootReportConsistent;
  const formalPass = runnerResult.formalPass === true && bootReportConsistent;
  const overallPass = runnerResult.overallPass === true && bootReportConsistent;
  const exitCode = bootReportConsistent
    ? runnerResult.exitCode
    : M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES.FAIL;
  return makeLaunchResult({
    dryRun,
    executed: runnerResult.executed === true,
    stage: typeof runnerResult.stage === 'string' ? runnerResult.stage : 'runner',
    ok,
    windowValid: runnerResult.windowValid === true && bootReportConsistent,
    formalPass,
    overallPass,
    exitCode,
    lock: plan.summary.lock,
    drivers: plan.summary.drivers,
    windowOutcome: plan.summary.windowOutcome,
    ...runnerBootFields,
    runner: runnerResult,
    errors: runnerErrors,
    warnings: basePatch.warnings.concat(runnerWarnings),
    notes: [
      'in-process launcher 已调用 M388 runM1FormalWindowRunner；锁协议/驱动/outerMeta 裁决全部在 runner 内完成',
      '本 envelope 的 ok/windowValid/formalPass/exitCode 镜像 runner 结果；完整产物见 runner 字段',
      'bootPrewarmMs 分项单列披露（不计入 ≤20ms 冷挂载门）；负向核验 templateLevelWarmupPoints=0 / wasmInstantiateCallsDuringMountIR=0 仅在实测通过时为 0，未测为 null',
    ],
  });
}

export const M1_FORMAL_WINDOW_LAUNCH = Object.freeze({
  schemaVersion: M1_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
  kind: M1_FORMAL_WINDOW_LAUNCH_KIND,
  tool: M1_FORMAL_WINDOW_LAUNCH_TOOL,
  exitCodes: M1_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  defaults: M1_FORMAL_WINDOW_LAUNCH_DEFAULTS,
  allowedKeys: ALLOWED_LAUNCH_KEYS,
  forbiddenKeys: FORBIDDEN_LAUNCH_KEYS,
  callbackKeys: CALLBACK_KEYS,
  lockPassThroughKeys: LOCK_PASS_THROUGH_KEYS,
  lockReservedKeys: LOCK_RESERVED_KEYS,
});
