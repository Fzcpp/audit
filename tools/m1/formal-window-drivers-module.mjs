// M421: production M1 seven-arm drivers-module binding
// (audit-m1-formal-window-drivers-module/1).
//
// M373 (tools/m1/formal-window-drivers.mjs) is the binding layer that turns an
// already-assembled deps contract into the nine M369 drivers
// (prepareWindow + 7 in-window arms + readOuterMeta). M388's --drivers-module
// accepts { drivers | driverDeps, windowOutcome? } (or runnerInput), but no
// production module built that contract from real capture artifacts. This
// module is that producer:
//
//   - prepareWindow: accepts either an explicit formal env manifest or raw
//     collected envFacts which are validated/built by the M421 formal env
//     manifest builder (win32 / Chrome 159 / AMD D3D11 / viewport 390x844 /
//     dprs [1,2] / fonts); environment / evidenceLayers / disclosure (or the
//     disclosure parts) are forwarded verbatim to M373 without fabrication.
//   - coldMount / hudL1 / glDraw / scroll / box / irVsOld: forwards the
//     captured sections/arms (or static mountIR results) to M373; each arm
//     must have a source before a lock is acquired.
//   - vsChrome: forwards M373's arm / runner / officialGolden /
//     officialGoldenCorpus sources unchanged, and adds one delegation path:
//     vsChrome.officialGoldenRun { corpusDir, candidates, pixelmatch,
//     decodePng?, ... } calls the existing M379 runner (runOfficialGoldenMetrics
//     with includeArm:true -> M374 metrics bridge -> M335 arm builder) and
//     feeds its arm into M373. No metric formula or threshold is inlined here.
//   - windowOutcome: optional outcomeFacts go through the M421 windowOutcome
//     aggregator (missing fields stay absent -> fail-closed).
//
// The result is validated with createM1FormalWindowDrivers (M373) so a
// malformed / unknown-key / threshold-smuggling deps object fails closed here
// rather than inside the lock.
//
// Entry points:
//   buildM1FormalWindowDriverDeps(input, options?) -> envelope { ok, deps, ... }
//   buildM1FormalWindowRunnerInput(input, options?) -> envelope { ok, runnerInput, ... }
//   loadM1FormalWindowRunnerInputFromFile(path, options?) -> envelope
//   runnerInput()                                  -> async loader for --drivers-module
//                                                    (reads $M1_FORMAL_WINDOW_RUNNER_INPUT)
//   M1_FORMAL_WINDOW_DRIVERS_MODULE                -> frozen metadata

import fs from 'node:fs';
import path from 'node:path';

import {
  createM1FormalWindowDrivers,
} from './formal-window-drivers.mjs';
import { validateM1FormalEnvManifest } from './formal-env-manifest.mjs';
import { buildM1FormalEnvManifest } from './formal-env-manifest-builder.mjs';
import { aggregateM1FormalWindowOutcome } from './formal-window-outcome.mjs';
import { runOfficialGoldenMetrics } from './official-golden-metrics-run.mjs';

export const M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION = 'audit-m1-formal-window-drivers-module/1';
export const M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND = 'audit-m1-formal-window-drivers-module';
export const M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL = 'audit-m1-formal-window-drivers-module';
export const M1_FORMAL_WINDOW_RUNNER_INPUT_ENV = 'M1_FORMAL_WINDOW_RUNNER_INPUT';

export const M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS = Object.freeze([
  'prepare', 'mountir', 'coldMount', 'hudL1', 'box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll',
]);

export const M1_FORMAL_WINDOW_PREPARE_KEYS = Object.freeze([
  'manifest', 'envFacts', 'environment', 'evidenceLayers', 'disclosure',
  'tierCounts', 'dprReadback', 'golden', 'glCounting',
]);

export const M1_FORMAL_WINDOW_SECTION_KEYS = Object.freeze({
  mountir: Object.freeze(['results', 'runner']),
  coldMount: Object.freeze(['section', 'runner']),
  hudL1: Object.freeze(['section', 'runner']),
  box: Object.freeze(['arm', 'runner']),
  irVsOld: Object.freeze(['arm', 'runner']),
  glDraw: Object.freeze(['section', 'runner']),
  scroll: Object.freeze(['section', 'runner']),
});

export const M1_FORMAL_WINDOW_VSCHROME_KEYS = Object.freeze([
  'arm', 'runner', 'officialGolden', 'officialGoldenCorpus', 'officialGoldenRun',
]);

export const M1_FORMAL_WINDOW_OFFICIAL_GOLDEN_RUN_KEYS = Object.freeze([
  'corpusDir', 'candidates', 'candidateTemplate', 'candidateTexts',
  'pixelmatch', 'decodePng', 'generatedAt', 'cwd', 'codecInfo',
]);

const FORBIDDEN_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'approvals',
  'outerMeta', 'outerMetaPath', 'outerMetaReadFile', 'windowValid', 'exclusiveWindow',
  'report', 'verdict', 'bundle',
]);

const RUNNER_INPUT_KEYS = Object.freeze(['driverDeps', 'drivers', 'windowOutcome']);
const INPUT_KEYS = Object.freeze([...M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS, 'outcomeFacts']);
const MOUNTIR_DERIVED_ARMS = Object.freeze(['coldMount', 'hudL1', 'glDraw', 'scroll']);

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

function clonePlain(value, pathLabel, errors) {
  return cloneDepsValue(value, pathLabel, errors);
}

function cloneDepsValue(value, pathLabel, errors, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  let isArr = false;
  try {
    isArr = Array.isArray(value);
  } catch (error) {
    errors.push({ path: pathLabel, code: 'unreadable-field', message: `${pathLabel} 无法判定数组形态：${safeErrorMessage(error)}` });
    return undefined;
  }
  if (seen.has(value)) {
    errors.push({ path: pathLabel, code: 'cyclic-input', message: `${pathLabel} 存在循环引用（拒绝非 JSON 输入）` });
    return undefined;
  }
  if (isArr) {
    const out = [];
    seen.set(value, out);
    try {
      const len = value.length;
      for (let i = 0; i < len; i += 1) {
        if (!hasOwn(value, i)) {
          errors.push({ path: `${pathLabel}[${i}]`, code: 'invalid-type', message: `${pathLabel}[${i}] 不能为稀疏数组空洞` });
          out.push(null);
          continue;
        }
        const item = readOwn(value, i);
        if (item.unreadable) {
          errors.push({ path: `${pathLabel}[${i}]`, code: 'unreadable-field', message: `${pathLabel}[${i}] 无法读取：${item.error}` });
          out.push(null);
          continue;
        }
        const cloned = cloneDepsValue(item.value, `${pathLabel}[${i}]`, errors, seen);
        out.push(cloned === undefined ? null : cloned);
      }
    } catch (error) {
      errors.push({ path: pathLabel, code: 'unreadable-field', message: `${pathLabel} 无法枚举：${safeErrorMessage(error)}` });
    }
    seen.delete(value);
    return out;
  }
  if (!isPlainObject(value)) return value;
  const out = {};
  seen.set(value, out);
  let keys = [];
  try {
    keys = Object.keys(value);
  } catch (error) {
    errors.push({ path: pathLabel, code: 'unreadable-field', message: `${pathLabel} 键无法枚举：${safeErrorMessage(error)}` });
    seen.delete(value);
    return out;
  }
  for (const key of keys) {
    const childPath = `${pathLabel}.${key}`;
    const field = readOwn(value, key);
    if (field.unreadable) {
      errors.push({ path: childPath, code: 'unreadable-field', message: `${childPath} 无法读取：${field.error}` });
      continue;
    }
    const cloned = cloneDepsValue(field.value, childPath, errors, seen);
    if (cloned !== undefined) {
      Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
    }
  }
  seen.delete(value);
  return out;
}

function readPlainSection(input, key, allowedKeys, errors) {
  const field = readOwn(input, key);
  if (!field.present || field.value === undefined) return null;
  if (field.unreadable) {
    errors.push({ path: key, code: 'unreadable-field', message: `${key} 无法读取：${field.error}` });
    return null;
  }
  if (!isPlainObject(field.value)) {
    errors.push({ path: key, code: 'invalid-type', message: `${key} 必须为普通对象（收到 ${describe(field.value)}）` });
    return null;
  }
  let keys = [];
  try {
    keys = Object.keys(field.value);
  } catch (error) {
    errors.push({ path: key, code: 'unreadable-field', message: `${key} 键无法枚举：${safeErrorMessage(error)}` });
    return null;
  }
  for (const child of keys) {
    if (FORBIDDEN_KEYS.includes(child)) {
      errors.push({ path: `${key}.${child}`, code: 'threshold-override-rejected', message: `${key}.${child} 被拒绝：阈值/窗口声明/outerMeta 不接受调用方注入` });
    } else if (!allowedKeys.includes(child)) {
      errors.push({ path: `${key}.${child}`, code: 'unexpected-field', message: `未知字段 ${key}.${child}（只接受 ${allowedKeys.join(', ')}）` });
    }
  }
  return field.value;
}

// ---------------------------------------------------------------------------
// Driver deps builder
// ---------------------------------------------------------------------------

function buildPrepare(input, errors, summary) {
  const section = readPlainSection(input, 'prepare', M1_FORMAL_WINDOW_PREPARE_KEYS, errors);
  if (section === null) {
    errors.push({ path: 'prepare', code: 'missing-dependency', message: '缺少 prepare（prepareWindow 需要 manifest 或 envFacts 及伴生披露）' });
    return null;
  }
  const manifestField = readOwn(section, 'manifest');
  const envFactsField = readOwn(section, 'envFacts');
  if (manifestField.present && envFactsField.present) {
    errors.push({ path: 'prepare.manifest', code: 'conflicting-sources', message: 'prepare.manifest 与 prepare.envFacts 只能提供其一' });
    return null;
  }
  if (envFactsField.present) {
    if (envFactsField.unreadable) {
      errors.push({ path: 'prepare.envFacts', code: 'unreadable-field', message: `prepare.envFacts 无法读取：${envFactsField.error}` });
      return null;
    }
    const built = buildM1FormalEnvManifest(envFactsField.value);
    if (!built.ok) {
      for (const e of built.errors) {
        errors.push({ path: `prepare.envFacts.${e.path === '$' ? '' : `${e.path}.`}`.replace(/\.$/, ''), code: e.code, message: e.message });
      }
      return null;
    }
    summary.prepareManifestSource = 'envFacts';
    return {
      manifest: built.manifest,
      ...copyPrepareParts(section, errors),
    };
  }
  if (manifestField.present) {
    if (manifestField.unreadable) {
      errors.push({ path: 'prepare.manifest', code: 'unreadable-field', message: `prepare.manifest 无法读取：${manifestField.error}` });
      return null;
    }
    if (isPlainObject(manifestField.value)) {
      let check = null;
      try {
        check = validateM1FormalEnvManifest(manifestField.value);
      } catch (error) {
        errors.push({ path: 'prepare.manifest', code: 'invalid-manifest', message: `validateM1FormalEnvManifest 抛错：${safeErrorMessage(error)}` });
        return null;
      }
      if (check.ok !== true) {
        for (const e of check.errors) {
          errors.push({ path: `prepare.manifest.${e.path === '$' ? '' : e.path}`.replace(/\.$/, ''), code: e.code, message: e.message });
        }
        return null;
      }
      summary.prepareManifestSource = 'manifest';
    } else if (typeof manifestField.value === 'function') {
      summary.prepareManifestSource = 'provider';
    } else {
      errors.push({ path: 'prepare.manifest', code: 'invalid-type', message: `prepare.manifest 必须为正式环境 manifest 对象或 async provider（收到 ${describe(manifestField.value)}）` });
      return null;
    }
    return {
      manifest: clonePlain(manifestField.value, 'prepare.manifest', errors),
      ...copyPrepareParts(section, errors),
    };
  }
  errors.push({ path: 'prepare.manifest', code: 'missing-dependency', message: 'prepare 必须提供 manifest 或 envFacts（M1 正式环境清单）' });
  return null;
}

function copyPrepareParts(section, errors) {
  const out = {};
  for (const key of ['environment', 'evidenceLayers', 'disclosure', 'tierCounts', 'dprReadback', 'golden', 'glCounting']) {
    const field = readOwn(section, key);
    if (!field.present || field.value === undefined) continue;
    if (field.unreadable) {
      errors.push({ path: `prepare.${key}`, code: 'unreadable-field', message: `prepare.${key} 无法读取：${field.error}` });
      continue;
    }
    const cloned = cloneDepsValue(field.value, `prepare.${key}`, errors);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function buildSectionArm(input, key, errors) {
  const section = readPlainSection(input, key, M1_FORMAL_WINDOW_SECTION_KEYS[key], errors);
  if (section === null) return null;
  const keys = M1_FORMAL_WINDOW_SECTION_KEYS[key];
  const presentKeys = keys.filter((k) => readOwn(section, k).present && readOwn(section, k).value !== undefined);
  if (presentKeys.length === 0) {
    errors.push({ path: key, code: 'missing-arm-source', message: `${key} 至少需要 ${keys.join(' 或 ')} 之一` });
    return null;
  }
  if (presentKeys.length > 1) {
    // M373 rejects >1 source only at arm-execution time (inside the lock);
    // mirror that exclusivity here so a misconfigured config fails closed
    // in preflight instead of burning a formal-window cycle.
    errors.push({ path: key, code: 'conflicting-sources', message: `${key} 只能提供 ${keys.join(' 或 ')} 之一（收到 ${presentKeys.join(', ')}，互斥）` });
    return null;
  }
  const out = {};
  for (const k of presentKeys) {
    const field = readOwn(section, k);
    if (field.unreadable) {
      errors.push({ path: `${key}.${k}`, code: 'unreadable-field', message: `${key}.${k} 无法读取：${field.error}` });
      continue;
    }
    const cloned = cloneDepsValue(field.value, `${key}.${k}`, errors);
    if (cloned !== undefined) out[k] = cloned;
  }
  return out;
}

function buildVsChrome(input, errors, options, summary) {
  if (!readOwn(input, 'vsChrome').present || readOwn(input, 'vsChrome').value === undefined) {
    errors.push({ path: 'vsChrome', code: 'missing-arm-source', message: 'vsChrome 缺少来源（提供 arm / runner / officialGolden / officialGoldenCorpus / officialGoldenRun 之一）' });
    return null;
  }
  const section = readPlainSection(input, 'vsChrome', M1_FORMAL_WINDOW_VSCHROME_KEYS, errors);
  if (section === null) return null;
  const presentKeys = M1_FORMAL_WINDOW_VSCHROME_KEYS.filter((k) => readOwn(section, k).present && readOwn(section, k).value !== undefined);
  if (presentKeys.length === 0) {
    errors.push({ path: 'vsChrome', code: 'missing-arm-source', message: 'vsChrome 至少需要 arm / runner / officialGolden / officialGoldenCorpus / officialGoldenRun 之一' });
    return null;
  }
  if (presentKeys.length > 1 && !presentKeys.includes('officialGoldenRun')) {
    errors.push({ path: 'vsChrome', code: 'conflicting-sources', message: `vsChrome 只能提供 arm / runner / officialGolden / officialGoldenCorpus / officialGoldenRun 之一（收到 ${presentKeys.join(', ')}，互斥）` });
    return null;
  }
  const runField = readOwn(section, 'officialGoldenRun');
  if (!runField.present) {
    const out = {};
    for (const k of presentKeys) {
      const field = readOwn(section, k);
      if (field.unreadable) {
        errors.push({ path: `vsChrome.${k}`, code: 'unreadable-field', message: `vsChrome.${k} 无法读取：${field.error}` });
        continue;
      }
      const cloned = cloneDepsValue(field.value, `vsChrome.${k}`, errors);
      if (cloned !== undefined) out[k] = cloned;
    }
    return out;
  }
  if (presentKeys.length > 1) {
    errors.push({ path: 'vsChrome.officialGoldenRun', code: 'conflicting-sources', message: `vsChrome.officialGoldenRun 与 ${presentKeys.filter((k) => k !== 'officialGoldenRun').join(', ')} 互斥` });
    return null;
  }
  const run = runField.value;
  if (!isPlainObject(run)) {
    errors.push({ path: 'vsChrome.officialGoldenRun', code: 'invalid-type', message: `vsChrome.officialGoldenRun 必须为普通对象（收到 ${describe(run)}）` });
    return null;
  }
  for (const key of Object.keys(run)) {
    if (!M1_FORMAL_WINDOW_OFFICIAL_GOLDEN_RUN_KEYS.includes(key)) {
      errors.push({ path: `vsChrome.officialGoldenRun.${key}`, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${M1_FORMAL_WINDOW_OFFICIAL_GOLDEN_RUN_KEYS.join(', ')}）` });
    }
  }
  const corpusDir = readOwn(run, 'corpusDir');
  if (!corpusDir.present || typeof corpusDir.value !== 'string' || corpusDir.value.length === 0) {
    errors.push({ path: 'vsChrome.officialGoldenRun.corpusDir', code: 'missing-field', message: 'officialGoldenRun 需要非空 corpusDir' });
  }
  const pixelmatch = readOwn(run, 'pixelmatch');
  if (!pixelmatch.present || typeof pixelmatch.value !== 'function') {
    errors.push({ path: 'vsChrome.officialGoldenRun.pixelmatch', code: 'missing-field', message: 'officialGoldenRun 需要注入 pixelmatch 函数（M379 桥零依赖，不隐式解析 node_modules）' });
  }
  const decodePng = readOwn(run, 'decodePng');
  if (decodePng.present && decodePng.value !== undefined && typeof decodePng.value !== 'function') {
    errors.push({ path: 'vsChrome.officialGoldenRun.decodePng', code: 'invalid-type', message: 'decodePng 必须为函数' });
  }
  if (errors.length > 0) return null;
  const runImpl = typeof options.runOfficialGoldenMetrics === 'function'
    ? options.runOfficialGoldenMetrics
    : runOfficialGoldenMetrics;
  let result;
  try {
    result = runImpl({
      corpusDir: run.corpusDir,
      ...(run.candidates === undefined ? {} : { candidates: run.candidates }),
      ...(run.candidateTemplate === undefined ? {} : { candidateTemplate: run.candidateTemplate }),
      ...(run.candidateTexts === undefined ? {} : { candidateTexts: run.candidateTexts }),
      pixelmatch: run.pixelmatch,
      ...(run.decodePng === undefined ? {} : { decodePng: run.decodePng }),
      ...(run.generatedAt === undefined ? {} : { generatedAt: run.generatedAt }),
      ...(run.cwd === undefined ? {} : { cwd: run.cwd }),
      ...(run.codecInfo === undefined ? {} : { codecInfo: run.codecInfo }),
      includeArm: true,
    });
  } catch (error) {
    errors.push({ path: 'vsChrome.officialGoldenRun', code: 'official-golden-run-failed', message: `M379 runOfficialGoldenMetrics 失败：${safeErrorMessage(error)}` });
    return null;
  }
  if (!isPlainObject(result)) {
    errors.push({ path: 'vsChrome.officialGoldenRun', code: 'official-golden-run-failed', message: 'M379 runOfficialGoldenMetrics 必须返回对象' });
    return null;
  }
  const armField = readOwn(result, 'arm');
  if (!armField.present || !isPlainObject(armField.value)) {
    errors.push({ path: 'vsChrome.officialGoldenRun.arm', code: 'official-golden-arm-missing', message: 'M379 结果缺少 arm（必须 includeArm:true 且环境/语料校验通过）' });
    return null;
  }
  summary.delegatedOfficialGoldenRun = true;
  const clonedArm = cloneDepsValue(armField.value, 'vsChrome.officialGoldenRun.arm', errors);
  if (clonedArm === undefined || errors.length > 0) return null;
  return { arm: clonedArm };
}

/**
 * Build a M373-compatible deps contract from captured production artifacts.
 * Never fabricates measurements; unknown keys / threshold overrides /
 * incomplete arm sources fail closed. Validated with
 * createM1FormalWindowDrivers before returning.
 *
 * @param {object} input
 * @param {object} [options] { runOfficialGoldenMetrics? }
 * @returns {object} deeply frozen envelope { schemaVersion, kind, tool, ok, deps, errors, warnings, summary }
 */
export function buildM1FormalWindowDriverDeps(input, options = {}) {
  const errors = [];
  const warnings = [];
  const summary = {
    prepareManifestSource: null,
    delegatedOfficialGoldenRun: false,
    arms: [],
  };
  const finish = (deps) => deepFreeze({
    schemaVersion: M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
    kind: `${M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND}/deps`,
    tool: M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
    ok: errors.length === 0 && deps !== null,
    deps: errors.length === 0 ? deps : null,
    errors,
    warnings,
    summary,
  });

  if (!isPlainObject(input)) {
    errors.push({ path: '$', code: 'invalid-input', message: `driver deps 输入必须为普通对象（收到 ${describe(input)}）` });
    return finish(null);
  }
  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return finish(null);
  }
  for (const key of Object.keys(options)) {
    if (key !== 'runOfficialGoldenMetrics') {
      errors.push({ path: `options.${key}`, code: 'unexpected-option', message: `未知 options 字段 ${key}（只接受 runOfficialGoldenMetrics）` });
    } else if (typeof options[key] !== 'function') {
      errors.push({ path: 'options.runOfficialGoldenMetrics', code: 'invalid-option', message: 'runOfficialGoldenMetrics 必须为函数' });
    }
  }

  let keys = [];
  try {
    keys = Object.keys(input);
  } catch (error) {
    errors.push({ path: '$', code: 'unreadable-field', message: `输入键无法枚举：${safeErrorMessage(error)}` });
    return finish(null);
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.includes(key)) {
      errors.push({ path: key, code: 'threshold-override-rejected', message: `${key} 被拒绝：阈值/窗口声明/outerMeta 不接受调用方注入` });
    } else if (!M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS.includes(key)) {
      errors.push({ path: key, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS.join(', ')}）` });
    }
  }

  const deps = {};
  const prepare = buildPrepare(input, errors, summary);
  if (prepare !== null) {
    deps.prepare = prepare;
    summary.arms.push('prepare');
  }

  const mountir = buildSectionArm(input, 'mountir', errors);
  if (mountir !== null) {
    deps.mountir = mountir;
    summary.arms.push('mountir');
  }
  for (const key of ['coldMount', 'hudL1', 'glDraw', 'scroll', 'box', 'irVsOld']) {
    const arm = buildSectionArm(input, key, errors);
    if (arm !== null) {
      deps[key] = arm;
      summary.arms.push(key);
    }
  }
  const vsChrome = buildVsChrome(input, errors, options, summary);
  if (vsChrome !== null) {
    deps.vsChrome = vsChrome;
    summary.arms.push('vsChrome');
  }

  // Early fail-closed: the four mountIR-derived arms must have some source
  // (shared mountir results/runner or explicit sections) before locking.
  if (mountir === null) {
    for (const key of MOUNTIR_DERIVED_ARMS) {
      if (!hasOwn(deps, key) && !errors.some((e) => e.path === key || e.path.startsWith(`${key}.`))) {
        errors.push({ path: key, code: 'missing-arm-source', message: `${key} 缺少来源（提供 mountir.results/runner 或显式 ${key}.section/runner）` });
      }
    }
  }
  for (const key of ['box', 'irVsOld']) {
    if (!hasOwn(deps, key) && !errors.some((e) => e.path === key || e.path.startsWith(`${key}.`))) {
      errors.push({ path: key, code: 'missing-arm-source', message: `${key} 缺少来源（提供 ${key}.arm 或 ${key}.runner）` });
    }
  }

  if (errors.length > 0) return finish(null);

  try {
    createM1FormalWindowDrivers(deps);
  } catch (error) {
    const code = error && typeof error.code === 'string' && error.code.length > 0 ? error.code : 'driver-deps-invalid';
    errors.push({ path: '$', code, message: `createM1FormalWindowDrivers 拒绝 deps：${safeErrorMessage(error)}` });
    return finish(null);
  }

  return finish(deps);
}

// ---------------------------------------------------------------------------
// Runner input builder (driverDeps + optional aggregated windowOutcome)
// ---------------------------------------------------------------------------

/**
 * Build the M388 runnerInput contract { driverDeps, windowOutcome? } from
 * captured production artifacts + raw outcome facts.
 *
 * @param {object} input
 * @param {object} [options] { runOfficialGoldenMetrics? }
 * @returns {object} deeply frozen envelope
 */
export function buildM1FormalWindowRunnerInput(input, options = {}) {
  const errors = [];
  const warnings = [];
  const summary = {
    deps: null,
    outcome: null,
  };
  const finish = (runnerInput) => deepFreeze({
    schemaVersion: M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
    kind: `${M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND}/runner-input`,
    tool: M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
    ok: errors.length === 0 && runnerInput !== null,
    runnerInput: errors.length === 0 ? runnerInput : null,
    errors,
    warnings,
    summary,
  });

  if (!isPlainObject(input)) {
    errors.push({ path: '$', code: 'invalid-input', message: `runner input 必须为普通对象（收到 ${describe(input)}）` });
    return finish(null);
  }
  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return finish(null);
  }
  let keys = [];
  try {
    keys = Object.keys(input);
  } catch (error) {
    errors.push({ path: '$', code: 'unreadable-field', message: `输入键无法枚举：${safeErrorMessage(error)}` });
    return finish(null);
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.includes(key)) {
      errors.push({ path: key, code: 'threshold-override-rejected', message: `${key} 被拒绝：阈值/窗口声明/outerMeta 不接受调用方注入` });
    } else if (!INPUT_KEYS.includes(key)) {
      errors.push({ path: key, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${INPUT_KEYS.join(', ')}）` });
    }
  }
  if (errors.length > 0) return finish(null);

  const depsInput = {};
  for (const key of M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS) {
    if (hasOwn(input, key)) depsInput[key] = input[key];
  }
  const depsEnvelope = buildM1FormalWindowDriverDeps(depsInput, options);
  for (const e of depsEnvelope.errors) errors.push({ path: `deps.${e.path === '$' ? '' : `${e.path}.`}`.replace(/\.$/, ''), code: e.code, message: e.message });
  for (const w of depsEnvelope.warnings) warnings.push(w);
  summary.deps = depsEnvelope.summary;
  if (!depsEnvelope.ok) return finish(null);

  const runnerInput = { driverDeps: depsEnvelope.deps };
  if (hasOwn(input, 'outcomeFacts')) {
    const outcomeEnvelope = aggregateM1FormalWindowOutcome(input.outcomeFacts);
    if (outcomeEnvelope.errors.length > 0) {
      for (const e of outcomeEnvelope.errors) {
        errors.push({ path: `outcomeFacts.${e.path === '$' ? '' : `${e.path}.`}`.replace(/\.$/, ''), code: e.code, message: e.message });
      }
      for (const w of outcomeEnvelope.warnings) warnings.push(w);
      summary.outcome = {
        ok: false,
        complete: false,
        present: outcomeEnvelope.present,
        missing: outcomeEnvelope.missing,
        invalid: outcomeEnvelope.invalid,
      };
      return finish(null);
    }
    for (const w of outcomeEnvelope.warnings) warnings.push(w);
    runnerInput.windowOutcome = outcomeEnvelope.windowOutcome;
    summary.outcome = {
      ok: outcomeEnvelope.ok,
      complete: outcomeEnvelope.complete,
      present: outcomeEnvelope.present,
      missing: outcomeEnvelope.missing,
      invalid: outcomeEnvelope.invalid,
    };
  }

  return finish(runnerInput);
}

/**
 * Read a JSON runner-input config file and build the runnerInput contract.
 * Pure read; no browser/lock/file writes.
 */
export async function loadM1FormalWindowRunnerInputFromFile(configPath, options = {}) {
  const errors = [];
  const finish = (runnerInput) => deepFreeze({
    schemaVersion: M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
    kind: `${M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND}/config-load`,
    tool: M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
    ok: errors.length === 0 && runnerInput !== null,
    runnerInput: errors.length === 0 ? runnerInput : null,
    errors,
    warnings: [],
  });
  if (typeof configPath !== 'string' || configPath.trim().length === 0) {
    errors.push({ path: 'configPath', code: 'invalid-option', message: 'configPath 必须为非空字符串路径' });
    return finish(null);
  }
  let text;
  try {
    const readFile = isPlainObject(options) && typeof options.readFile === 'function' ? options.readFile : fs.readFileSync;
    text = await readFile(path.resolve(configPath), 'utf8');
  } catch (error) {
    errors.push({ path: 'configPath', code: 'config-read-failed', message: `无法读取 runner input 配置：${safeErrorMessage(error)}` });
    return finish(null);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (error) {
    errors.push({ path: 'configPath', code: 'config-parse-failed', message: `runner input 配置 JSON 解析失败：${safeErrorMessage(error)}` });
    return finish(null);
  }
  const parsedOptions = isPlainObject(options) && isPlainObject(options.buildOptions) ? options.buildOptions : {};
  const built = buildM1FormalWindowRunnerInput(parsed, parsedOptions);
  if (!built.ok) {
    for (const e of built.errors) errors.push({ path: `config.${e.path === '$' ? '' : `${e.path}.`}`.replace(/\.$/, ''), code: e.code, message: e.message });
    return finish(null);
  }
  return finish(built.runnerInput);
}

/**
 * M388 --drivers-module loader: reads $M1_FORMAL_WINDOW_RUNNER_INPUT (path to
 * a JSON config), builds { driverDeps, windowOutcome? }. Throws on any
 * missing/invalid input (M388 CLI turns that into exit 2 fail-closed).
 */
export async function runnerInput() {
  const configPath = process.env[M1_FORMAL_WINDOW_RUNNER_INPUT_ENV];
  if (typeof configPath !== 'string' || configPath.trim().length === 0) {
    throw new Error(`M1 formal drivers-module 需要显式环境变量 ${M1_FORMAL_WINDOW_RUNNER_INPUT_ENV} 指向 runner input JSON 配置（绝不隐式读取真实环境/语料）`);
  }
  const loaded = await loadM1FormalWindowRunnerInputFromFile(configPath);
  if (!loaded.ok) {
    const first = loaded.errors[0];
    throw new Error(`M1 formal runner input 构建失败：${first ? `[${first.code}] ${first.message}` : 'unknown error'}`);
  }
  return loaded.runnerInput;
}

export const M1_FORMAL_WINDOW_DRIVERS_MODULE = Object.freeze({
  schemaVersion: M1_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
  kind: M1_FORMAL_WINDOW_DRIVERS_MODULE_KIND,
  tool: M1_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
  runnerInputEnv: M1_FORMAL_WINDOW_RUNNER_INPUT_ENV,
  runnerInputKeys: RUNNER_INPUT_KEYS,
  inputKeys: INPUT_KEYS,
  topLevelKeys: M1_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS,
  prepareKeys: M1_FORMAL_WINDOW_PREPARE_KEYS,
  sectionKeys: M1_FORMAL_WINDOW_SECTION_KEYS,
  vsChromeKeys: M1_FORMAL_WINDOW_VSCHROME_KEYS,
  officialGoldenRunKeys: M1_FORMAL_WINDOW_OFFICIAL_GOLDEN_RUN_KEYS,
  mountirDerivedArms: MOUNTIR_DERIVED_ARMS,
  forbiddenKeys: FORBIDDEN_KEYS,
});
