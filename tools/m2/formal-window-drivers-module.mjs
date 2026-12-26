// M427: production M2 formal-window drivers-module binding
// (audit-m2-formal-window-drivers-module/1).
//
// M364 (tools/m2/formal-window-drivers.mjs) is the binding layer that turns an
// assembled deps contract into the six M360 drivers (prepareWindow,
// runColdDeckArm, runOptinDual, runPageErrorSweep, runCircuitDrill,
// readOuterMeta) and delegates each one to the real arm modules (M359 bundle
// binding, M344 cold-deck timing, M343 local dual-run, M356/M349 pageerror
// collectors + M372 sweep trajectories, M340/M352 circuit drill). M387's
// runner accepts `drivers`, but no production module built that contract from
// a declarative, env-validated configuration. This module is that producer:
//
//   - prepare: requires the M359 bundle input plus exactly one environment
//     source:
//       envFacts      raw host facts -> M427 formal-env-manifest-builder
//                     (M2_FORMAL_ENV_RULES: win32 / Chrome 159 / AMD D3D11 /
//                     git sha / wasm sha / optional bundles)
//       manifest      an already-shaped env manifest, validated by the same
//                     builder (no fabrication, no passing non-compliant env)
//       environment   plain object -> validated by the same builder; function
//                     provider -> forwarded verbatim to M364 (invoked by
//                     M364 outside the lock, validated there)
//     disclosure / tierCounts / readback are forwarded unchanged.
//   - coldDeck / dualRun / pageErrorSweep / circuitDrill: forwarded to M364
//     after early shape checks (plain object, no snake_case, no forbidden
//     threshold/window keys, coldDeck newContext+measure present, pairs >=
//     M344 COLD_DECK_MIN_PER_ARM). Every real arm/browser/trajectory callback
//     stays in the M364 deps contract; no capture/trajectory logic is copied
//     and no hard-gate threshold is inlined here.
//   - outerMeta / outerMetaPath: REJECTED. M387 binds the final outerMeta from
//     M378's lock protocol (readOuterMeta is never invoked), so a caller
//     supplied outerMeta could only be an attempted forgery.
//   - outcomeFacts (runnerInput builder): raw in-window facts go through the
//     M427 windowOutcome aggregator (missing fields stay absent -> fail-closed).
//
// The final deps are validated with M364 createM2FormalWindowDrivers() so a
// malformed / unknown-key / threshold-smuggling deps object fails closed here
// rather than inside the lock.
//
// Entry points:
//   buildM2FormalWindowDriverDeps(input, options?) -> envelope { ok, deps, drivers, ... }
//   buildM2FormalWindowRunnerInput(input, options?) -> envelope { ok, runnerInput, ... }
//   M2_FORMAL_WINDOW_DRIVERS_MODULE                -> frozen metadata
//
// The config object is supplied programmatically: M364 driver deps carry real
// callbacks (M344 newContext/measure, M343 runner/browser, M356/M349
// drivePage/browser), so there is deliberately no JSON-only config path —
// functions must be real callbacks injected by the caller.

import { createM2FormalWindowDrivers } from './formal-window-drivers.mjs';
import { COLD_DECK_MIN_PER_ARM } from './cold-deck-timing.mjs';
import { buildM2FormalEnvManifest } from './formal-env-manifest-builder.mjs';
import { aggregateM2FormalWindowOutcome } from './formal-window-outcome.mjs';

export const M2_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION = 'audit-m2-formal-window-drivers-module/1';
export const M2_FORMAL_WINDOW_DRIVERS_MODULE_KIND = 'audit-m2-formal-window-drivers-module';
export const M2_FORMAL_WINDOW_DRIVERS_MODULE_TOOL = 'audit-m2-formal-window-drivers-module';

export const M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS = Object.freeze([
  'prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill',
]);

export const M2_FORMAL_WINDOW_PREPARE_KEYS = Object.freeze([
  'bundle', 'readback', 'envFacts', 'manifest', 'environment', 'disclosure', 'tierCounts',
]);

export const M2_FORMAL_WINDOW_REJECTED_OUTERMETA_KEYS = Object.freeze(['outerMeta', 'outerMetaPath']);

const FORBIDDEN_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'approvals',
  'windowValid', 'exclusiveWindow', 'bundle', 'report', 'verdict', 'formalPass', 'overallPass',
  'windowId',
]);

const SECTION_FORBIDDEN_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'windowValid', 'exclusiveWindow', 'outerMeta',
  'outerMetaPath', 'report', 'verdict', 'formalPass', 'overallPass', 'windowId',
]);

const RUNNER_INPUT_KEYS = Object.freeze(['drivers', 'driverDeps', 'windowOutcome']);
const INPUT_KEYS = Object.freeze([...M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS, 'outcomeFacts']);
const SECTION_NAMES = Object.freeze(['prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill']);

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

// Clone config values preserving callbacks/functions verbatim (M364 deps carry
// real newContext/measure/runner/drivePage/browser callbacks). Plain objects
// and arrays are rebuilt fresh; cycles and throwing getters are reported.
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
    if (field.value === undefined) continue;
    const cloned = cloneDepsValue(field.value, childPath, errors, seen);
    if (cloned !== undefined) {
      Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
    }
  }
  seen.delete(value);
  return out;
}

function readSection(input, key, allowedKeys, errors) {
  const field = readOwn(input, key);
  if (!field.present) return null;
  if (field.unreadable) {
    errors.push({ path: key, code: 'unreadable-field', message: `${key} 无法读取：${field.error}` });
    return null;
  }
  if (field.value === undefined) return null;
  if (!isPlainObject(field.value)) {
    errors.push({ path: key, code: 'invalid-type', message: `${key} 必须为普通对象（收到 ${describe(field.value)}）` });
    return null;
  }
  let symbols = [];
  try {
    symbols = Object.getOwnPropertySymbols(field.value);
  } catch {
    symbols = [];
  }
  if (symbols.length > 0) {
    errors.push({ path: key, code: 'invalid-option', message: `${key} 含 symbol 键（拒绝非规范配置）` });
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
    if (SECTION_FORBIDDEN_KEYS.includes(child)) {
      errors.push({ path: `${key}.${child}`, code: 'threshold-override-rejected', message: `${key}.${child} 被拒绝：M2 硬门阈值/窗口策略/outerMeta/裁决声明锁定，不接受覆盖` });
    } else if (child.includes('_')) {
      errors.push({ path: `${key}.${child}`, code: 'invalid-option', message: `${key}.${child} 为 snake_case/下划线键名；只接受 camelCase 规范字段` });
    } else if (!allowedKeys.includes(child)) {
      errors.push({ path: `${key}.${child}`, code: 'unexpected-field', message: `未知字段 ${key}.${child}（只接受 ${allowedKeys.join(', ')}）` });
    }
  }
  return field.value;
}

// Allowed keys mirror M364's readConfigObject tables; kept here only to give
// a clear pre-lock error path. The driver-level tables stay authoritative
// because M364 still validates every section at invocation time.
const SECTION_ALLOWED_KEYS = Object.freeze({
  prepare: M2_FORMAL_WINDOW_PREPARE_KEYS,
  coldDeck: Object.freeze(['newContext', 'measure', 'pairs', 'approvals']),
  dualRun: Object.freeze([
    'runner', 'games', 'outDir', 'seed', 'log', 'bundleScript', 'buildBundle', 'extraSteps',
    'readySelectors', 'screenSelectors', 'gameSpecs', 'browser', 'driver', 'chromium', 'slot',
    'teamDir', 'slotOwner', 'slotTask', 'slotPid', 'cwd', 'env', 'typoraRoot', 'chromePath',
    'headless', 'serverUrl', 'gamesRoot', 'viewport', 'eventTapOptions', 'stepTimeoutMs',
    'ignoreRects', 'liveProbeFields',
  ]),
  pageErrorSweep: Object.freeze([
    'runner', 'browser', 'newContext', 'drivePage', 'arms', 'games', 'viewport', 'serverUrl',
    'stepTimeoutMs', 'readyWaitMs', 'gotoTimeoutMs', 'readySelectorTimeoutMs', 'maxEvents',
    'whiteScreen', 'evaluate', 'log',
  ]),
  circuitDrill: Object.freeze([
    'browserDriver', 'drivePage', 'drillOptions', 'browser', 'chromium', 'launchBrowser',
    'loadChromium', 'realBrowser', 'slot', 'teamDir', 'slotOwner', 'slotTask', 'slotPid',
    'typoraRoot', 'env', 'cwd', 'auditRoot', 'viewport', 'timeoutMs', 'log', 'now', 'chromePath',
    'headless',
  ]),
});

// ---------------------------------------------------------------------------
// Section builders
// ---------------------------------------------------------------------------

function mapEnvErrors(envErrors, prefix) {
  return envErrors.map((e) => ({
    path: e.path === '$' ? prefix : `${prefix}.${e.path}`,
    code: e.code,
    message: e.message,
  }));
}

function buildPrepare(input, errors, summary) {
  const raw = readSection(input, 'prepare', SECTION_ALLOWED_KEYS.prepare, errors);
  if (raw === null) {
    if (!errors.some((e) => e.path === 'prepare' || e.path.startsWith('prepare.'))) {
      errors.push({ path: 'prepare', code: 'missing-dependency', message: '缺少 prepare（M364 prepareWindow 需要 M359 bundle 输入 + 环境来源）' });
    }
    return null;
  }
  const out = {};
  const bundleField = readOwn(raw, 'bundle');
  if (bundleField.unreadable) {
    errors.push({ path: 'prepare.bundle', code: 'unreadable-field', message: `prepare.bundle 无法读取：${bundleField.error}` });
  } else if (!bundleField.present || bundleField.value === undefined) {
    errors.push({ path: 'prepare.bundle', code: 'missing-dependency', message: 'prepare.bundle 必需（M359 buildAuditBundleBinding 输入：files/paths+reader + roles）' });
  } else if (!isPlainObject(bundleField.value)) {
    errors.push({ path: 'prepare.bundle', code: 'invalid-type', message: `prepare.bundle 必须为普通对象（收到 ${describe(bundleField.value)}）` });
  } else {
    const cloned = cloneDepsValue(bundleField.value, 'prepare.bundle', errors);
    if (cloned !== undefined) out.bundle = cloned;
  }

  const envSources = [];
  for (const key of ['envFacts', 'manifest', 'environment']) {
    const field = readOwn(raw, key);
    if (field.present && (field.unreadable || field.value !== undefined)) envSources.push({ key, field });
  }
  if (envSources.length === 0) {
    errors.push({ path: 'prepare.environment', code: 'missing-dependency', message: 'prepare 必须提供 envFacts / manifest / environment 之一（M2 正式环境清单）' });
  } else if (envSources.length > 1) {
    errors.push({
      path: `prepare.${envSources[1].key}`,
      code: 'conflicting-sources',
      message: `prepare.${envSources.map((s) => s.key).join(' / ')} 只能提供其一（拒绝矛盾环境来源）`,
    });
  } else {
    const { key, field } = envSources[0];
    if (field.unreadable) {
      errors.push({ path: `prepare.${key}`, code: 'unreadable-field', message: `prepare.${key} 无法读取：${field.error}` });
    } else if (key === 'environment' && typeof field.value === 'function') {
      out.environment = field.value;
      summary.prepareManifestSource = 'provider';
    } else {
      const built = buildM2FormalEnvManifest(field.value);
      if (!built.ok) {
        for (const mapped of mapEnvErrors(built.errors, `prepare.${key}`)) errors.push(mapped);
      } else {
        out.environment = built.manifest;
        summary.prepareManifestSource = key;
        summary.environmentDerived = {
          osPlatform: built.derived.osPlatform,
          chromeVersion: built.derived.chromeVersion,
          chromeMajor: built.derived.chromeMajor,
          bundlesBound: built.derived.bundlesBound,
        };
      }
    }
  }

  for (const key of ['readback', 'disclosure', 'tierCounts']) {
    const field = readOwn(raw, key);
    if (!field.present) continue;
    if (field.unreadable) {
      errors.push({ path: `prepare.${key}`, code: 'unreadable-field', message: `prepare.${key} 无法读取：${field.error}` });
      continue;
    }
    if (field.value === undefined) continue;
    const cloned = cloneDepsValue(field.value, `prepare.${key}`, errors);
    if (cloned !== undefined) out[key] = cloned;
  }
  summary.arms.push('prepare');
  return out;
}

function buildColdDeck(input, errors, summary) {
  const raw = readSection(input, 'coldDeck', SECTION_ALLOWED_KEYS.coldDeck, errors);
  if (raw === null) {
    if (!errors.some((e) => e.path === 'coldDeck' || e.path.startsWith('coldDeck.'))) {
      errors.push({ path: 'coldDeck', code: 'missing-dependency', message: '缺少 coldDeck（M364 runColdDeckArm 需要 newContext/measure）' });
    }
    return null;
  }
  const out = cloneDepsValue(raw, 'coldDeck', errors);
  if (out === undefined || !isPlainObject(out)) return null;
  if (typeof out.newContext !== 'function' || typeof out.measure !== 'function') {
    errors.push({ path: 'coldDeck', code: 'missing-dependency', message: 'coldDeck 需要注入 newContext(step) 与 measure(context, step) 函数（M344 createColdDeckBrowserDriver 接口）' });
  }
  if (hasOwn(out, 'pairs') && out.pairs !== undefined) {
    if (!Number.isInteger(out.pairs) || out.pairs < COLD_DECK_MIN_PER_ARM) {
      errors.push({
        path: 'coldDeck.pairs',
        code: 'invalid-option',
        message: `coldDeck.pairs 必须为 >= ${COLD_DECK_MIN_PER_ARM} 的整数（M344 每臂最小样本数，不内联阈值）`,
      });
    }
  }
  if (hasOwn(out, 'approvals') && out.approvals !== undefined && !isPlainObject(out.approvals)) {
    errors.push({ path: 'coldDeck.approvals', code: 'invalid-option', message: 'coldDeck.approvals 若提供必须为普通对象（严格 JSON）' });
  }
  summary.arms.push('coldDeck');
  return out;
}

function buildPassThroughSection(input, key, errors, summary) {
  const raw = readSection(input, key, SECTION_ALLOWED_KEYS[key], errors);
  if (raw === null) {
    if (!errors.some((e) => e.path === key || e.path.startsWith(`${key}.`))) {
      errors.push({ path: key, code: 'missing-dependency', message: `缺少 ${key}（M364 驱动 ${key} 需要注入真实臂配置；circuitDrill 可传空对象使用 M340 纯 Node drill）` });
    }
    return null;
  }
  const out = cloneDepsValue(raw, key, errors);
  if (out === undefined || !isPlainObject(out)) return null;
  summary.arms.push(key);
  return out;
}

// ---------------------------------------------------------------------------
// Driver deps builder
// ---------------------------------------------------------------------------

/**
 * Build an M364-compatible deps contract from a declarative config (env facts
 * validated by the M427 env builder, real arm configs forwarded). Never
 * fabricates measurements; unknown keys / threshold overrides / missing
 * sections / caller-supplied outerMeta fail closed. Validated with
 * createM2FormalWindowDrivers before returning.
 *
 * @param {object} input
 * @param {object} [options] must be an empty plain object
 * @returns {object} deeply frozen envelope { schemaVersion, kind, tool, ok, deps, drivers, errors, warnings, summary }
 */
export function buildM2FormalWindowDriverDeps(input, options = {}) {
  const errors = [];
  const warnings = [];
  const summary = {
    prepareManifestSource: null,
    environmentDerived: null,
    arms: [],
  };
  const finish = (deps, drivers) => deepFreeze({
    schemaVersion: M2_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
    kind: `${M2_FORMAL_WINDOW_DRIVERS_MODULE_KIND}/deps`,
    tool: M2_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
    ok: errors.length === 0 && deps !== null && drivers !== null,
    deps: errors.length === 0 ? deps : null,
    drivers: errors.length === 0 ? drivers : null,
    errors,
    warnings,
    summary,
  });

  if (!isPlainObject(input)) {
    errors.push({ path: '$', code: 'invalid-input', message: `driver deps 输入必须为普通对象（收到 ${describe(input)}）` });
    return finish(null, null);
  }
  if (!isPlainObject(options)) {
    errors.push({ path: 'options', code: 'invalid-option', message: `options 必须为普通对象（收到 ${describe(options)}）` });
    return finish(null, null);
  }
  for (const key of Object.keys(options)) {
    errors.push({ path: `options.${key}`, code: 'unexpected-option', message: `未知 options 字段 ${key}（不接受任何选项覆盖）` });
  }

  let keys = [];
  try {
    keys = Object.keys(input);
  } catch (error) {
    errors.push({ path: '$', code: 'unreadable-field', message: `输入键无法枚举：${safeErrorMessage(error)}` });
    return finish(null, null);
  }
  for (const key of keys) {
    if (M2_FORMAL_WINDOW_REJECTED_OUTERMETA_KEYS.includes(key)) {
      errors.push({
        path: key,
        code: 'outermeta-injection-rejected',
        message: `${key} 被拒绝：M387 的 outerMeta 只能由 M378 锁协议驱动产出（readOuterMeta 永不被调用），禁止调用方注入窗口元数据`,
      });
    } else if (FORBIDDEN_KEYS.includes(key)) {
      errors.push({ path: key, code: 'threshold-override-rejected', message: `${key} 被拒绝：阈值/窗口声明/裁决字段不接受调用方注入` });
    } else if (!M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS.includes(key)) {
      errors.push({ path: key, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS.join(', ')}）` });
    }
  }

  const deps = {};
  const prepare = buildPrepare(input, errors, summary);
  if (prepare !== null) deps.prepare = prepare;
  const coldDeck = buildColdDeck(input, errors, summary);
  if (coldDeck !== null) deps.coldDeck = coldDeck;
  const dualRun = buildPassThroughSection(input, 'dualRun', errors, summary);
  if (dualRun !== null) deps.dualRun = dualRun;
  const pageErrorSweep = buildPassThroughSection(input, 'pageErrorSweep', errors, summary);
  if (pageErrorSweep !== null) deps.pageErrorSweep = pageErrorSweep;
  const circuitDrill = buildPassThroughSection(input, 'circuitDrill', errors, summary);
  if (circuitDrill !== null) deps.circuitDrill = circuitDrill;

  if (errors.length > 0) return finish(null, null);

  let drivers;
  try {
    drivers = createM2FormalWindowDrivers(deps);
  } catch (error) {
    const code = error && typeof error.code === 'string' && error.code.length > 0 ? error.code : 'driver-deps-invalid';
    errors.push({ path: '$', code, message: `createM2FormalWindowDrivers 拒绝 deps：${safeErrorMessage(error)}` });
    return finish(null, null);
  }
  return finish(deps, drivers);
}

// ---------------------------------------------------------------------------
// Runner input builder ({ drivers, windowOutcome? })
// ---------------------------------------------------------------------------

/**
 * Build the M387 runnerInput contract { drivers, windowOutcome? } from a
 * declarative config + raw outcome facts.
 *
 * @param {object} input
 * @param {object} [options] must be an empty plain object
 * @returns {object} deeply frozen envelope { schemaVersion, kind, tool, ok, runnerInput, errors, warnings, summary }
 */
export function buildM2FormalWindowRunnerInput(input, options = {}) {
  const errors = [];
  const warnings = [];
  const summary = {
    deps: null,
    outcome: null,
  };
  const finish = (runnerInput) => deepFreeze({
    schemaVersion: M2_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
    kind: `${M2_FORMAL_WINDOW_DRIVERS_MODULE_KIND}/runner-input`,
    tool: M2_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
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
    if (M2_FORMAL_WINDOW_REJECTED_OUTERMETA_KEYS.includes(key)) {
      errors.push({
        path: key,
        code: 'outermeta-injection-rejected',
        message: `${key} 被拒绝：M387 的 outerMeta 只能由 M378 锁协议驱动产出（readOuterMeta 永不被调用），禁止调用方注入窗口元数据`,
      });
    } else if (FORBIDDEN_KEYS.includes(key)) {
      errors.push({ path: key, code: 'threshold-override-rejected', message: `${key} 被拒绝：阈值/窗口声明/裁决字段不接受调用方注入` });
    } else if (!INPUT_KEYS.includes(key)) {
      errors.push({ path: key, code: 'unexpected-field', message: `未知字段 ${key}（只接受 ${INPUT_KEYS.join(', ')}）` });
    }
  }
  if (errors.length > 0) return finish(null);

  const depsInput = {};
  for (const key of M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS) {
    if (hasOwn(input, key)) depsInput[key] = input[key];
  }
  const depsEnvelope = buildM2FormalWindowDriverDeps(depsInput, options);
  for (const e of depsEnvelope.errors) {
    errors.push({
      path: `deps.${e.path === '$' ? '' : `${e.path}.`}`.replace(/\.$/, ''),
      code: e.code,
      message: e.message,
    });
  }
  for (const w of depsEnvelope.warnings) warnings.push(w);
  summary.deps = depsEnvelope.summary;
  if (!depsEnvelope.ok) return finish(null);

  const runnerInput = { drivers: depsEnvelope.drivers };
  if (hasOwn(input, 'outcomeFacts')) {
    const outcomeField = readOwn(input, 'outcomeFacts');
    if (outcomeField.unreadable) {
      errors.push({ path: 'outcomeFacts', code: 'unreadable-field', message: `outcomeFacts 无法读取：${outcomeField.error}` });
      return finish(null);
    }
    const outcomeEnvelope = aggregateM2FormalWindowOutcome(outcomeField.value);
    if (outcomeEnvelope.errors.length > 0) {
      for (const e of outcomeEnvelope.errors) {
        errors.push({
          path: `outcomeFacts.${e.path === '$' ? '' : `${e.path}.`}`.replace(/\.$/, ''),
          code: e.code,
          message: e.message,
        });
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
    if (outcomeEnvelope.missing.length > 0) {
      warnings.push(`outcomeFacts 缺少字段（M387/M378 将保持 null/false 或缺失，窗口 fail-closed）：${outcomeEnvelope.missing.join(', ')}`);
    }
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

export const M2_FORMAL_WINDOW_DRIVERS_MODULE = Object.freeze({
  schemaVersion: M2_FORMAL_WINDOW_DRIVERS_MODULE_SCHEMA_VERSION,
  kind: M2_FORMAL_WINDOW_DRIVERS_MODULE_KIND,
  tool: M2_FORMAL_WINDOW_DRIVERS_MODULE_TOOL,
  runnerInputKeys: RUNNER_INPUT_KEYS,
  inputKeys: INPUT_KEYS,
  topLevelKeys: M2_FORMAL_WINDOW_DRIVER_TOP_LEVEL_KEYS,
  prepareKeys: M2_FORMAL_WINDOW_PREPARE_KEYS,
  sectionKeys: SECTION_ALLOWED_KEYS,
  rejectedOuterMetaKeys: M2_FORMAL_WINDOW_REJECTED_OUTERMETA_KEYS,
  forbiddenKeys: FORBIDDEN_KEYS,
  sectionForbiddenKeys: SECTION_FORBIDDEN_KEYS,
  minColdDeckPairs: COLD_DECK_MIN_PER_ARM,
});
