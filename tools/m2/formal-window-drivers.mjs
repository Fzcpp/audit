// M364: M2 formal window default driver bindings to the real arm modules.
//
// Why this module exists (M360 orchestrator + ADR-024 ruling 4 / docs/06 §4):
//   M360 (tools/m2/formal-window-orchestrator.mjs) wires the single clean
//   window phase order, state machine and fail-closed report, but its drivers
//   are injectable interfaces only. This module is the DEFAULT binding layer
//   that delegates each M360 driver to the real arm module:
//
//     prepareWindow      -> M359 audit-bundle-binding.mjs
//                           (buildAuditBundleBinding / composeAuditBundleEvidence)
//                           + M2 formal disclosure constants from
//                           formal-gate-schema.mjs (never hand-written literals)
//     runColdDeckArm     -> M344 cold-deck-timing.mjs
//                           (buildColdDeckRunPlan + createColdDeckBrowserDriver)
//     runOptinDual       -> M343 local-dual-run.mjs (runLocalDualRun)
//     runPageErrorSweep  -> M356 pageerror-collect.mjs (attachPageErrorCollector)
//                           per game/arm + M349 pageerror-formal.mjs
//                           (buildM2PageErrorSection pre-validation) + opt-in-arm
//                           executeStepAction + local-dual-run buildGameSpec
//                           (entry/readySelector) + M372 getSweepSteps for the
//                           default sweep-safe trajectory driver (boxhead waits
//                           for any declared adaptive-quality tier width;
//                           crossy-road ends on the paused #pause overlay without
//                           standalone #pause-exit navigation)
//     runCircuitDrill    -> M340 circuit-drill.mjs (runNodeCircuitDrill /
//                           runWindowResetDrill / buildCircuitDrillSection /
//                           runBrowserCircuitDrill) + M352 circuit-drill-browser.mjs
//                           (runCircuitDrillBrowserDriver) + M339 schema adapter
//                           toM2FormalCircuitSection pre-validation
//     readOuterMeta      -> raw outerMeta object / JSON file path, read ONCE into
//                           a strict single-read JSON snapshot (no self-report
//                           fabrication; window semantics stay with M360)
//
// M354 bundle assembly / M346 producer / M339 evaluator stay M360's internal
// phases (bundle-assembly / producer / evaluator); prepareWindow feeds the
// M359-bound environment.bundles / evidenceLayers / schema-derived disclosure
// that those real phases consume. M360's own cross-window binding and verdict
// cross-check remain untouched.
//
// What this module is / is not
// ----------------------------
//   - Pure Node binding layer: no file writes, no reports/ writes, no lock/slot
//     handling, no Chrome/Playwright launch by default. The only fs use is the
//     read-only readFileSync() for readOuterMeta JSON paths. Every browser /
//     Playwright / runner / page driver is injected by the caller; creating the
//     drivers never invokes an arm and never touches the filesystem.
//   - No fabricated window evidence, measurements, outerMeta, hashes, tier
//     counts or revisions: everything is delegated to the real arm modules or
//     supplied by the caller. Hard-gate thresholds are never inlined here and
//     threshold/window-policy option keys are rejected (fail-closed).
//   - Fail-closed structured errors: every failure throws
//     M2FormalWindowDriverError with { code, driver, details }. Missing
//     dependencies, option violations, arm failures and outputs that do not
//     match the M360 expected shape all fail closed instead of letting a bad
//     phase continue. M360 records thrown driver errors as driver-threw
//     (message carries the [m2-driver:<code>] prefix) and aborts the window.
//   - Return values are fresh deep-frozen JSON copies built from a strict
//     single-read snapshot (rejecting getters that throw, cycles, non-plain
//     prototypes, dangerous keys, undefined/NaN/Infinity, sparse arrays and
//     extra array properties). Caller inputs are never mutated and returned
//     objects never alias caller objects.
//
// deps contract (unknown / snake_case top-level keys are rejected):
//   {
//     prepare: {
//       bundle: <M359 buildAuditBundleBinding input (files map/array or paths+reader,
//                roles { runtime, compat } required for env.bundles binding)>,
//       readback?: <M359 in-page marker readback; when provided it is verified via
//                   composeAuditBundleEvidence and a mismatch rejects>,
//       environment: <host env manifest { os, chrome, gpu, git, wasm, ... } or
//                     async provider(ctx) returning it; bundles come from M359>,
//       disclosure?: <canonical ruled disclosure override; default is built from
//                     M2_FORMAL_REQUIRED_REGION / M2_FORMAL_REQUIRED_LIVE_FIELDS>,
//       tierCounts?: <optional structure disclosure, forwarded to M360
//                     prepareWindow output for M354 assembly>
//     },
//     coldDeck: { newContext(step), measure(context, step), pairs?, approvals? },
//     dualRun: { runner?: fn(options, ctx), ...M343 runLocalDualRun options },
//     pageErrorSweep: {
//       runner?: fn(input, ctx) -> traces[] | envelope,
//       browser? | newContext?: Playwright-shaped injection for per-arm contexts,
//       drivePage?: async ({ page, context, gameId, arm, ctx, options, collector })
//                   -> { steps, flowError?, completedArm, expectedSteps },
//       arms?: string[] (default ['native']; non-native arms require drivePage),
//       games?: string[] (default ctx.games.sweep / M2 nine games; must be all 9),
//       serverUrl?: string (required by the default trajectory driver),
//       viewport?, stepTimeoutMs?, readyWaitMs?, gotoTimeoutMs?,
//       readySelectorTimeoutMs?, maxEvents?, whiteScreen?, evaluate?, log?
//     },
//     circuitDrill: {
//       browserDriver?: fn(options, ctx) -> circuit-drill/1 browser arm result,
//       drivePage?: fn(args) -> { checks } (M340 injectable browser page driver),
//       drillOptions?: <M340/M352 drill options (camelCase only)>,
//       browser?, chromium?, launchBrowser?, loadChromium?, realBrowser?, slot?,
//       teamDir?, slotOwner?, slotTask?, slotPid?, typoraRoot?, env?, cwd?,
//       auditRoot?, viewport?, timeoutMs?, log?, now?, chromePath?, headless?
//     },
//     outerMeta: <raw outerMeta object | JSON file path> | outerMetaPath: <path>
//   }
//
// Entry point:
//   createM2FormalWindowDrivers(deps) -> frozen mapping with EXACTLY the six
//   M2_WINDOW_DRIVER_NAMES enumerable keys (so the mapping can be passed straight
//   to buildM2WindowPlan / runM2FormalWindow without unexpected-driver errors).

import { readFileSync } from 'node:fs';

import {
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_DRIVER_PHASE_MAP,
} from './formal-window-orchestrator.mjs';
import {
  buildAuditBundleBinding,
  composeAuditBundleEvidence,
} from './audit-bundle-binding.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  toM2FormalCircuitSection,
} from './formal-gate-schema.mjs';
import {
  COLD_DECK_MIN_PER_ARM,
  buildColdDeckRunPlan,
  createColdDeckBrowserDriver,
} from './cold-deck-timing.mjs';
import {
  DEFAULT_GAMES as DUAL_RUN_DEFAULT_GAMES,
  DEFAULT_STEP_TIMEOUT_MS,
  buildGameSpec,
  runLocalDualRun,
} from './local-dual-run.mjs';
import { M2_VIEWPORT, assertValidSteps, getSweepSteps } from './trajectories.mjs';
import {
  M2_PAGEERROR_ALLOWED_ARMS,
  M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
  buildM2PageErrorSection,
} from './pageerror-formal.mjs';
import { attachPageErrorCollector } from './pageerror-collect.mjs';
import { executeStepAction } from './optin-arm.mjs';
import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  buildCircuitDrillSection,
  runBrowserCircuitDrill,
} from './circuit-drill.mjs';
import { runCircuitDrillBrowserDriver } from './circuit-drill-browser.mjs';

export const M2_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION = 'audit-m2-formal-window-drivers/1';
export const M2_FORMAL_WINDOW_DRIVERS_KIND = 'audit-m2-formal-window-drivers';
export const M2_FORMAL_WINDOW_DRIVER_NAMES = Object.freeze([...M2_WINDOW_DRIVER_NAMES]);
export const M2_FORMAL_WINDOW_DRIVER_PHASE_MAP = M2_WINDOW_DRIVER_PHASE_MAP;

const FACTORY_NAME = 'createM2FormalWindowDrivers';
const D_NATIVE = 'native';
const DUAL_RUN_SCHEMA_VERSION = 'm2-optin-local-dual-run/1';
const OPTIN_P0_SCHEMA_VERSION = 'm2-dom-p0-optin/1';
const CIRCUIT_DRILL_SCHEMA_VERSION = 'circuit-drill/1';
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_THRESHOLD_KEYS = Object.freeze([
  'thresholds',
  'thresholdsOverride',
  'thresholdsOverrideInput',
  'windowPolicy',
  'policy',
  'maxLoadPct',
  'minSampleCounts',
]);
const DEFAULT_GOTO_TIMEOUT_MS = 90000;
const DEFAULT_READY_WAIT_MS = 800;
const DEFAULT_READY_SELECTOR_TIMEOUT_MS = 30000;

const TOP_LEVEL_KEYS = Object.freeze([
  'prepare',
  'coldDeck',
  'dualRun',
  'pageErrorSweep',
  'circuitDrill',
  'outerMeta',
  'outerMetaPath',
]);
const SECTION_KEYS = Object.freeze(['prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill']);

const PREPARE_KEYS = Object.freeze(['bundle', 'readback', 'environment', 'disclosure', 'tierCounts']);
const PREPARE_FORBIDDEN_ENV_KEYS = new Set([
  'outerMeta', 'windowValid', 'exclusiveWindow', 'windowValidChecks', 'windowValidFailedChecks',
  'thresholds', 'thresholdsOverride', 'windowPolicy', 'policy', 'maxLoadPct', 'coldDeck', 'p0',
  'pageErrors', 'circuitDrill', 'intervalRuling', 'verdict', 'formalPass', 'overallPass', 'accepted',
]);
const PREPARE_REQUIRED_ENV_SECTIONS = Object.freeze(['os', 'chrome', 'gpu', 'git', 'wasm']);

const COLD_DECK_KEYS = Object.freeze(['newContext', 'measure', 'pairs', 'approvals']);

const DUAL_RUN_KEYS = Object.freeze([
  'runner', 'games', 'outDir', 'seed', 'log', 'bundleScript', 'buildBundle', 'extraSteps',
  'readySelectors', 'screenSelectors', 'gameSpecs', 'browser', 'driver', 'chromium', 'slot',
  'teamDir', 'slotOwner', 'slotTask', 'slotPid', 'cwd', 'env', 'typoraRoot', 'chromePath',
  'headless', 'serverUrl', 'gamesRoot', 'viewport', 'eventTapOptions', 'stepTimeoutMs',
  'ignoreRects', 'liveProbeFields',
]);

const PAGE_ERROR_SWEEP_KEYS = Object.freeze([
  'runner', 'browser', 'newContext', 'drivePage', 'arms', 'games', 'viewport', 'serverUrl',
  'stepTimeoutMs', 'readyWaitMs', 'gotoTimeoutMs', 'readySelectorTimeoutMs', 'maxEvents',
  'whiteScreen', 'evaluate', 'log',
]);
const PAGE_ERROR_DRIVE_RESULT_KEYS = Object.freeze(['steps', 'flowError', 'completedArm', 'expectedSteps']);

const CIRCUIT_DRILL_KEYS = Object.freeze([
  'browserDriver', 'drivePage', 'drillOptions', 'browser', 'chromium', 'launchBrowser',
  'loadChromium', 'realBrowser', 'slot', 'teamDir', 'slotOwner', 'slotTask', 'slotPid',
  'typoraRoot', 'env', 'cwd', 'auditRoot', 'viewport', 'timeoutMs', 'log', 'now', 'chromePath',
  'headless',
]);
const CIRCUIT_FORBIDDEN_KEYS = Object.freeze([...FORBIDDEN_THRESHOLD_KEYS, 'windowMs', 'pinThreshold']);
const CIRCUIT_DRILL_OPTION_KEYS = Object.freeze([
  'forcedReasonCode', 'forcedL3Count', 'stepMs', 'pinnedProbeUpdates', 'slotIdLabel', 'slotId',
  'totalProbeSlots', 'probeChangedCounts', 'probeRepeats', 'skipProbe',
]);

// ---------------------------------------------------------------------------
// Structured driver error
// ---------------------------------------------------------------------------

export class M2FormalWindowDriverError extends Error {
  constructor(code, driver, message, details = null) {
    super(`[m2-driver:${code}] ${driver}: ${message}`);
    this.name = 'M2FormalWindowDriverError';
    this.code = code;
    this.driver = driver;
    this.details = details === undefined ? null : details;
  }
}

function driverFail(driver, code, message, details = null) {
  throw new M2FormalWindowDriverError(code, driver, message, details);
}

function safeErrorMessage(error) {
  try {
    if (error && typeof error.message === 'string' && error.message.length > 0) return error.message.slice(0, 800);
  } catch {
    // fall through
  }
  try {
    return String(error).slice(0, 800);
  } catch {
    return '[unprintable error]';
  }
}

function clipMessage(value, max = 400) {
  let text;
  try {
    text = typeof value === 'string' ? value : String(value);
  } catch {
    text = '[unprintable]';
  }
  return text.length > max ? text.slice(0, max) : text;
}

// ---------------------------------------------------------------------------
// Pure helpers (never throw on hostile input)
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

function describeValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') {
    const clipped = value.length > 120 ? `${value.slice(0, 117)}...` : value;
    return JSON.stringify(clipped);
  }
  if (type === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (type === 'boolean') return String(value);
  if (type === 'symbol' || type === 'bigint' || type === 'function') return type;
  try {
    if (Array.isArray(value)) return 'array';
  } catch {
    return '[unreadable]';
  }
  return type;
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

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    return json === undefined ? 'null' : json;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
  return `{${parts.join(',')}}`;
}

// ---------------------------------------------------------------------------
// Strict JSON single-read snapshot (same discipline as M360 cloneStrict)
// ---------------------------------------------------------------------------

function pushSnapshotError(errors, code, path, message) {
  errors.push({ code, path: path === undefined || path === '' ? '$' : path, message });
}

function cloneStrict(value, path, errors, seen, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      pushSnapshotError(errors, 'invalid-number', path || '$', `${path || '$'} 必须为有限数值（收到 ${describeValue(value)}）`);
      return undefined;
    }
    return value === 0 ? 0 : value;
  }
  if (type !== 'object') {
    pushSnapshotError(errors, 'invalid-type', path || '$', `${path || '$'} 必须为 JSON 值（收到 ${type}）`);
    return undefined;
  }
  if (depth > MAX_SNAPSHOT_DEPTH) {
    pushSnapshotError(errors, 'too-deep', path || '$', `${path || '$'} 超过最大嵌套深度 ${MAX_SNAPSHOT_DEPTH}`);
    return undefined;
  }
  if (seen.has(value)) {
    pushSnapshotError(errors, 'cyclic-input', path || '$', `${path || '$'} 存在循环引用（拒绝非 JSON 输入）`);
    return undefined;
  }
  seen.add(value);
  try {
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      pushSnapshotError(errors, 'unreadable-field', path || '$', `${path || '$'} 无法判定数组形态`);
      return undefined;
    }
    let symbols;
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) {
      pushSnapshotError(errors, 'unexpected-symbol-key', path || '$', `${path || '$'} 含 symbol 键（拒绝非 JSON 输入）`);
    }
    if (isArr) {
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        pushSnapshotError(errors, 'unreadable-field', path || '$', `${path || '$'} 无法枚举数组键`);
        return undefined;
      }
      let len;
      try {
        len = value.length;
      } catch {
        pushSnapshotError(errors, 'unreadable-field', path || '$', `${path || '$'} length 无法读取（getter/Proxy 抛错）`);
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
        pushSnapshotError(errors, 'invalid-type', path || '$', `${path || '$'} 数组长度非法`);
        return undefined;
      }
      for (const key of keys) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
          pushSnapshotError(errors, 'unexpected-field', `${path || ''}.${key}`, `${path || ''}.${key} 不是合法数组下标（拒绝额外属性）`);
        }
      }
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const itemPath = `${path || ''}[${i}]`;
        if (!hasOwn(value, i)) {
          pushSnapshotError(errors, 'invalid-type', itemPath, `${itemPath} 不能为稀疏数组空洞`);
          out.push(null);
          continue;
        }
        let item;
        try {
          item = value[i];
        } catch {
          pushSnapshotError(errors, 'unreadable-field', itemPath, `${itemPath} 无法读取（getter 抛错）`);
          out.push(null);
          continue;
        }
        const cloned = cloneStrict(item, itemPath, errors, seen, depth + 1);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) {
      pushSnapshotError(errors, 'non-plain-object', path || '$', `${path || '$'} 必须为普通对象（拒绝原型继承、Object.create(null) 与类实例）`);
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      pushSnapshotError(errors, 'unreadable-field', path || '$', `${path || '$'} 无法枚举键`);
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      const childPath = path ? `${path}.${key}` : key;
      if (DANGEROUS_KEYS.has(key)) {
        pushSnapshotError(errors, 'forbidden-key', childPath, `${childPath} 为不安全键名，拒绝输入`);
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch {
        pushSnapshotError(errors, 'unreadable-field', childPath, `${childPath} 无法读取（getter 抛错）`);
        continue;
      }
      if (child === undefined) {
        pushSnapshotError(errors, 'invalid-type', childPath, `${childPath} 不能为 undefined（非 JSON 值）`);
        continue;
      }
      const cloned = cloneStrict(child, childPath, errors, seen, depth + 1);
      if (cloned !== undefined) {
        Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function strictSnapshotJson(value) {
  const errors = [];
  const clone = cloneStrict(value, '$', errors, new Set(), 0);
  if (errors.length > 0) return { ok: false, value: null, errors };
  return { ok: true, value: clone, errors };
}

function summarizeSnapshotErrors(errors) {
  return errors.slice(0, 12).map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ').slice(0, 1200);
}

// M340's runBrowserCircuitDrill({ drivePage }) wrapper deliberately emits
// `raw: { ...raw, checks: undefined }`; JSON serialization omits undefined
// object properties, so remove exactly that key (plain object spread preserves
// every other field untouched; any remaining non-JSON / undefined value is
// still rejected fail-closed by strictSnapshotJson() on the final section).
function stripDrivePageChecksPlaceholder(result) {
  if (!isPlainObject(result) || !isPlainObject(result.raw)) return result;
  const raw = result.raw;
  if (!hasOwn(raw, 'checks') || raw.checks !== undefined) return result;
  const cleanedRaw = {};
  for (const key of Object.keys(raw)) {
    if (key === 'checks') continue;
    Object.defineProperty(cleanedRaw, key, {
      value: raw[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const out = {};
  for (const key of Object.keys(result)) {
    const value = key === 'raw' ? cleanedRaw : result[key];
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Option readers (single read; unknown / snake_case / forbidden keys reject)
// ---------------------------------------------------------------------------

function readConfigObject(raw, driver, label, allowedKeys, forbiddenKeys = []) {
  if (!isPlainObject(raw)) {
    driverFail(driver, 'invalid-dependency', `${label} 必须为普通对象（收到 ${describeValue(raw)}）`);
  }
  let keys;
  try {
    keys = Object.keys(raw);
  } catch (error) {
    driverFail(driver, 'invalid-dependency', `${label} 键无法枚举：${safeErrorMessage(error)}`);
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(raw);
  } catch {
    symbols = [];
  }
  if (symbols.length > 0) driverFail(driver, 'invalid-option', `${label} 含 symbol 键（拒绝非规范配置）`);
  const allowed = new Set(allowedKeys);
  const forbidden = new Set(forbiddenKeys);
  const out = {};
  for (const key of keys) {
    if (forbidden.has(key)) {
      driverFail(driver, 'threshold-override-rejected', `${label}.${key} 被拒绝：M2 硬门阈值/窗口策略锁定，不接受任何覆盖`);
    }
    if (key.includes('_')) {
      driverFail(driver, 'invalid-option', `${label}.${key} 为 snake_case/下划线键名；只接受 camelCase 规范字段`);
    }
    if (!allowed.has(key)) {
      driverFail(driver, 'unexpected-option', `未知配置项 ${label}.${key}（只接受 ${[...allowed].join(', ')}）`);
    }
    let value;
    try {
      value = raw[key];
    } catch (error) {
      driverFail(driver, 'invalid-option', `${label}.${key} 无法读取：${safeErrorMessage(error)}`);
    }
    if (value === undefined) continue;
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function getSection(state, key, driver) {
  const value = state.sections[key];
  if (value === undefined) {
    driverFail(
      driver,
      'missing-dependency',
      `缺少 deps.${key} 配置（${driver} 需要注入真实臂模块所需的底层 browser/playwright/runner 或数据源）`,
    );
  }
  return value;
}

function ctxPreferredGames(ctx) {
  try {
    if (ctx && typeof ctx === 'object' && ctx.games && typeof ctx.games === 'object') {
      const preferred = ctx.games.preferred;
      if (Array.isArray(preferred) && preferred.length > 0) return preferred.slice();
    }
  } catch {
    // fall through to M343 default
  }
  return DUAL_RUN_DEFAULT_GAMES.slice();
}

function ctxSweepGames(ctx) {
  try {
    if (ctx && typeof ctx === 'object' && ctx.games && typeof ctx.games === 'object') {
      const sweep = ctx.games.sweep;
      if (Array.isArray(sweep) && sweep.length > 0) return sweep.slice();
    }
  } catch {
    // fall through to M2 nine games
  }
  return M2_FORMAL_GAMES.slice();
}

// ---------------------------------------------------------------------------
// prepareWindow -> M359 audit-bundle-binding + M2 formal disclosure constants
// ---------------------------------------------------------------------------

function canonicalDisclosure() {
  return {
    ignoreRects: false,
    regions: [{
      gameId: M2_FORMAL_REQUIRED_REGION.gameId,
      selector: M2_FORMAL_REQUIRED_REGION.selector,
      scope: M2_FORMAL_REQUIRED_REGION.scope,
    }],
    liveFields: M2_FORMAL_REQUIRED_LIVE_FIELDS.map((item) => ({ probe: item.probe, field: item.field })),
  };
}

async function prepareWindowDriver(state, ctx) {
  const driver = 'prepareWindow';
  const cfg = readConfigObject(getSection(state, 'prepare', driver), driver, 'deps.prepare', PREPARE_KEYS);

  if (!hasOwn(cfg, 'bundle')) {
    driverFail(driver, 'missing-dependency', 'deps.prepare.bundle 必需（M359 buildAuditBundleBinding 输入：files/paths+reader + roles）');
  }
  let built;
  try {
    built = buildAuditBundleBinding(cfg.bundle);
  } catch (error) {
    driverFail(driver, 'prepare-bundle-build-threw', `M359 buildAuditBundleBinding 抛错：${safeErrorMessage(error)}`);
  }
  if (!built || built.ok !== true || !isPlainObject(built.binding)) {
    const summary = built && Array.isArray(built.errors)
      ? built.errors.slice(0, 12).map((e) => `${e.code}@${e.path}`).join(', ')
      : 'unknown';
    driverFail(driver, 'prepare-bundle-binding-failed', `M359 audit-bundle-binding 拒绝输入：${summary}`, {
      errors: built && Array.isArray(built.errors) ? built.errors.slice(0, 24) : [],
    });
  }
  const binding = built.binding;
  const envBundles = binding.envBundles;
  if (!isPlainObject(envBundles)
    || typeof envBundles.runtimeSha256 !== 'string'
    || typeof envBundles.compatSha256 !== 'string') {
    driverFail(driver, 'prepare-bundle-roles-missing', 'M359 binding 缺少 runtime/compat 角色绑定（deps.prepare.bundle.roles.runtime 与 roles.compat 均需指定存在文件）');
  }

  let evidenceLayers;
  if (hasOwn(cfg, 'readback')) {
    let composed;
    try {
      composed = composeAuditBundleEvidence(binding, cfg.readback);
    } catch (error) {
      driverFail(driver, 'prepare-bundle-marker-threw', `M359 composeAuditBundleEvidence 抛错：${safeErrorMessage(error)}`);
    }
    if (!composed || composed.ok !== true || !isPlainObject(composed.evidenceLayers)) {
      driverFail(
        driver,
        'prepare-bundle-marker-rejected',
        `M359 in-page marker readback 未通过：status=${composed && composed.status} reason=${composed && composed.reason}`,
        {
          status: composed ? composed.status : null,
          reason: composed ? composed.reason : null,
          problems: composed && Array.isArray(composed.problems) ? composed.problems.slice(0, 24) : [],
        },
      );
    }
    evidenceLayers = composed.evidenceLayers;
  } else {
    if (!isPlainObject(binding.evidenceLayers)) {
      driverFail(driver, 'prepare-bundle-binding-failed', 'M359 binding 未产出 evidenceLayers');
    }
    evidenceLayers = binding.evidenceLayers;
  }

  if (!hasOwn(cfg, 'environment')) {
    driverFail(driver, 'missing-dependency', 'deps.prepare.environment 必需（宿主环境 manifest 的 os/chrome/gpu/git/wasm 事实；bundles 由 M359 绑定）');
  }
  let hostEnv = cfg.environment;
  if (typeof hostEnv === 'function') {
    try {
      hostEnv = await hostEnv(ctx);
    } catch (error) {
      driverFail(driver, 'prepare-environment-provider-threw', `environment provider 抛错：${safeErrorMessage(error)}`);
    }
  }
  const envSnap = strictSnapshotJson(hostEnv);
  if (!envSnap.ok || !isPlainObject(envSnap.value)) {
    driverFail(
      driver,
      'prepare-environment-invalid',
      `deps.prepare.environment 必须是严格 JSON 普通对象（宿主实测事实，不接受 getter/非有限数/类实例）${envSnap.ok ? '' : `：${summarizeSnapshotErrors(envSnap.errors)}`}`,
      { errors: envSnap.errors.slice(0, 12) },
    );
  }
  const env = envSnap.value;
  for (const key of Object.keys(env)) {
    if (PREPARE_FORBIDDEN_ENV_KEYS.has(key)) {
      driverFail(driver, 'prepare-environment-forbidden-field', `environment 不得携带 ${key}（窗口/阈值/臂数据/裁决只能由对应阶段与锁定模块产生）`);
    }
  }
  const missingSections = PREPARE_REQUIRED_ENV_SECTIONS.filter((key) => !hasOwn(env, key) || !isPlainObject(env[key]));
  if (missingSections.length > 0) {
    driverFail(driver, 'prepare-environment-incomplete', `environment 缺少必需宿主段（普通对象）：${missingSections.join(', ')}`, { missing: missingSections });
  }
  if (hasOwn(env, 'bundles') && canonicalStringify(env.bundles) !== canonicalStringify(envBundles)) {
    driverFail(driver, 'prepare-environment-bundle-conflict', 'environment.bundles 与 M359 binding.envBundles 不一致（拒绝矛盾 bundle 绑定）');
  }
  env.bundles = envBundles;

  let disclosure;
  if (hasOwn(cfg, 'disclosure')) {
    const discSnap = strictSnapshotJson(cfg.disclosure);
    if (!discSnap.ok || !isPlainObject(discSnap.value)) {
      driverFail(driver, 'prepare-disclosure-invalid', 'deps.prepare.disclosure 必须为严格 JSON 普通对象', {
        errors: discSnap.errors.slice(0, 12),
      });
    }
    disclosure = discSnap.value;
    if (!hasOwn(disclosure, 'ignoreRects') || !hasOwn(disclosure, 'regions') || !hasOwn(disclosure, 'liveFields')) {
      driverFail(driver, 'prepare-disclosure-incomplete', 'disclosure 必须显式含 ignoreRects / regions / liveFields（语义由 M354/M339 复核）');
    }
  } else {
    disclosure = canonicalDisclosure();
  }

  const out = {
    environment: env,
    evidenceLayers,
    disclosure,
  };
  if (hasOwn(cfg, 'tierCounts')) {
    const tierSnap = strictSnapshotJson(cfg.tierCounts);
    if (!tierSnap.ok || !isPlainObject(tierSnap.value)) {
      driverFail(driver, 'prepare-tier-counts-invalid', 'deps.prepare.tierCounts 若提供必须为严格 JSON 普通对象', {
        errors: tierSnap.errors.slice(0, 12),
      });
    }
    out.tierCounts = tierSnap.value;
  }
  const finalSnap = strictSnapshotJson(out);
  if (!finalSnap.ok) {
    driverFail(driver, 'invalid-output', `prepareWindow 输出不是严格 JSON：${summarizeSnapshotErrors(finalSnap.errors)}`, {
      errors: finalSnap.errors.slice(0, 12),
    });
  }
  return deepFreeze(finalSnap.value);
}

// ---------------------------------------------------------------------------
// runColdDeckArm -> M344 buildColdDeckRunPlan + createColdDeckBrowserDriver
// ---------------------------------------------------------------------------

async function coldDeckArmDriver(state, ctx) {
  const driver = 'runColdDeckArm';
  const cfg = readConfigObject(getSection(state, 'coldDeck', driver), driver, 'deps.coldDeck', COLD_DECK_KEYS, FORBIDDEN_THRESHOLD_KEYS);
  if (typeof cfg.newContext !== 'function' || typeof cfg.measure !== 'function') {
    driverFail(driver, 'missing-dependency', 'deps.coldDeck 需要注入 newContext(step) 与 measure(context, step) 函数（M344 createColdDeckBrowserDriver 接口）');
  }
  let pairs = COLD_DECK_MIN_PER_ARM;
  if (hasOwn(cfg, 'pairs')) {
    if (!Number.isInteger(cfg.pairs) || cfg.pairs < COLD_DECK_MIN_PER_ARM) {
      driverFail(driver, 'invalid-option', `deps.coldDeck.pairs 必须为 >= ${COLD_DECK_MIN_PER_ARM} 的整数（M344 每臂最小样本数，不内联阈值）`);
    }
    pairs = cfg.pairs;
  }
  let approvals = null;
  if (hasOwn(cfg, 'approvals')) {
    const snap = strictSnapshotJson(cfg.approvals);
    if (!snap.ok || !isPlainObject(snap.value)) {
      driverFail(driver, 'invalid-option', 'deps.coldDeck.approvals 若提供必须为严格 JSON 普通对象', { errors: snap.errors.slice(0, 12) });
    }
    approvals = snap.value;
  }

  let plan;
  try {
    plan = buildColdDeckRunPlan({ pairs });
  } catch (error) {
    driverFail(driver, 'cold-deck-plan-threw', `M344 buildColdDeckRunPlan 抛错：${safeErrorMessage(error)}`);
  }
  const browserDriver = createColdDeckBrowserDriver({ newContext: cfg.newContext, measure: cfg.measure });
  if (!browserDriver || browserDriver.wired !== true) {
    driverFail(driver, 'missing-dependency', 'M344 cold-deck browser driver 未接线（newContext/measure 缺失）');
  }
  let records;
  try {
    records = await browserDriver.runPlan(plan);
  } catch (error) {
    driverFail(driver, 'cold-deck-driver-threw', `M344 cold-deck driver 失败：${safeErrorMessage(error)}`);
  }
  if (!Array.isArray(records) || records.length !== plan.steps.length || records.length === 0) {
    driverFail(driver, 'invalid-output', `M344 driver 返回非预期样本数组（期望 ${plan.steps.length} 条，收到 ${Array.isArray(records) ? records.length : describeValue(records)}）`);
  }
  const snap = strictSnapshotJson(records);
  if (!snap.ok) {
    driverFail(driver, 'invalid-output', `冷卡组样本不是严格 JSON：${summarizeSnapshotErrors(snap.errors)}`, { errors: snap.errors.slice(0, 12) });
  }
  const out = { samples: snap.value };
  if (approvals !== null) out.approvals = approvals;
  const finalSnap = strictSnapshotJson(out);
  if (!finalSnap.ok) {
    driverFail(driver, 'invalid-output', `冷卡组输出不是严格 JSON：${summarizeSnapshotErrors(finalSnap.errors)}`, { errors: finalSnap.errors.slice(0, 12) });
  }
  return deepFreeze(finalSnap.value);
}

// ---------------------------------------------------------------------------
// runOptinDual -> M343 runLocalDualRun
// ---------------------------------------------------------------------------

async function optinDualDriver(state, ctx) {
  const driver = 'runOptinDual';
  const cfg = readConfigObject(getSection(state, 'dualRun', driver), driver, 'deps.dualRun', DUAL_RUN_KEYS, FORBIDDEN_THRESHOLD_KEYS);
  const runner = hasOwn(cfg, 'runner') ? cfg.runner : runLocalDualRun;
  if (typeof runner !== 'function') {
    driverFail(driver, 'invalid-option', `deps.dualRun.runner 必须为函数（收到 ${describeValue(runner)}）`);
  }
  const options = {};
  for (const key of Object.keys(cfg)) {
    if (key === 'runner') continue;
    Object.defineProperty(options, key, { value: cfg[key], enumerable: true, writable: true, configurable: true });
  }
  if (!hasOwn(options, 'games')) options.games = ctxPreferredGames(ctx);

  let report;
  try {
    report = await runner(options, ctx);
  } catch (error) {
    driverFail(driver, 'optin-dual-driver-threw', `M343 runLocalDualRun 抛错：${safeErrorMessage(error)}`);
  }
  const snap = strictSnapshotJson(report);
  if (!snap.ok || !isPlainObject(snap.value)) {
    driverFail(
      driver,
      'invalid-output',
      `M343 运行报告必须是严格 JSON 普通对象${snap.ok ? '' : `：${summarizeSnapshotErrors(snap.errors)}`}`,
      { errors: snap.errors.slice(0, 12) },
    );
  }
  const r = snap.value;
  if (r.schemaVersion !== DUAL_RUN_SCHEMA_VERSION) {
    driverFail(driver, 'optin-dual-schema-unsupported', `M343 运行报告 schemaVersion 必须为 ${JSON.stringify(DUAL_RUN_SCHEMA_VERSION)}（收到 ${describeValue(r.schemaVersion)}）`);
  }
  if (r.status !== 'completed') {
    driverFail(
      driver,
      'optin-dual-not-completed',
      `M343 运行报告 status=${describeValue(r.status)}（要求 completed；pending-integration/slot-unavailable 等一律拒绝）${typeof r.reason === 'string' ? ` reason=${r.reason}` : ''}`,
      { status: r.status, reason: typeof r.reason === 'string' ? r.reason : null },
    );
  }
  if (r.ok !== true) {
    driverFail(driver, 'optin-dual-not-ok', `M343 运行报告 ok=${describeValue(r.ok)}（红项/未闭合，拒绝继续）`, { ok: r.ok });
  }
  if (!isPlainObject(r.p0) || r.p0.schemaVersion !== OPTIN_P0_SCHEMA_VERSION) {
    driverFail(
      driver,
      'invalid-output',
      `M343 运行报告缺少 p0 臂报告或 schemaVersion 非 ${JSON.stringify(OPTIN_P0_SCHEMA_VERSION)}（收到 ${describeValue(isPlainObject(r.p0) ? r.p0.schemaVersion : r.p0)}）`,
    );
  }
  if (r.p0.ok !== true) {
    driverFail(driver, 'optin-dual-p0-not-ok', `M343 p0 臂报告 ok=${describeValue(r.p0.ok)}（红项拒绝继续）`, { p0Ok: r.p0.ok });
  }
  return deepFreeze(r);
}

// ---------------------------------------------------------------------------
// runPageErrorSweep -> M356 collector per game/arm + M349 builder pre-check
// ---------------------------------------------------------------------------

function resolveSweepGames(raw, ctx, driver) {
  let list;
  if (raw !== undefined) list = raw;
  else list = ctxSweepGames(ctx);
  if (!Array.isArray(list)) {
    driverFail(driver, 'invalid-option', `deps.pageErrorSweep.games 必须为 M2 九款游戏数组（收到 ${describeValue(list)}）`);
  }
  const gameSet = new Set(M2_FORMAL_GAMES);
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || !gameSet.has(item)) {
      driverFail(driver, 'invalid-option', `deps.pageErrorSweep.games 含未知游戏 ${describeValue(item)}（只接受 M2 九款：${M2_FORMAL_GAMES.join(', ')}）`);
    }
    if (seen.has(item)) driverFail(driver, 'invalid-option', `deps.pageErrorSweep.games 重复游戏 ${JSON.stringify(item)}`);
    seen.add(item);
  }
  const missing = M2_FORMAL_GAMES.filter((gameId) => !seen.has(gameId));
  if (missing.length > 0) {
    driverFail(driver, 'pageerror-sweep-games-incomplete', `9 款 pageerror 巡检缺游戏（missing = unknown，不判绿）：${missing.join(', ')}`, { missing });
  }
  return M2_FORMAL_GAMES.slice();
}

function resolveSweepArms(raw, driver) {
  const list = raw === undefined ? [D_NATIVE] : raw;
  if (!Array.isArray(list) || list.length === 0) {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.arms 必须为非空臂名数组');
  }
  const out = [];
  const seen = new Set();
  for (const arm of list) {
    if (typeof arm !== 'string' || !M2_PAGEERROR_ALLOWED_ARMS.includes(arm)) {
      driverFail(driver, 'invalid-option', `deps.pageErrorSweep.arms 含未知臂 ${describeValue(arm)}（允许：${M2_PAGEERROR_ALLOWED_ARMS.join(', ')}）`);
    }
    if (seen.has(arm)) driverFail(driver, 'invalid-option', `deps.pageErrorSweep.arms 重复臂 ${JSON.stringify(arm)}`);
    seen.add(arm);
    out.push(arm);
  }
  return out;
}

function resolveSweepViewport(raw, driver) {
  if (raw === undefined) {
    return { width: M2_VIEWPORT.width, height: M2_VIEWPORT.height, deviceScaleFactor: M2_VIEWPORT.deviceScaleFactor };
  }
  const opts = readConfigObject(raw, driver, 'deps.pageErrorSweep.viewport', ['width', 'height', 'deviceScaleFactor']);
  const width = hasOwn(opts, 'width') ? opts.width : M2_VIEWPORT.width;
  const height = hasOwn(opts, 'height') ? opts.height : M2_VIEWPORT.height;
  const deviceScaleFactor = hasOwn(opts, 'deviceScaleFactor') ? opts.deviceScaleFactor : 1;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.viewport.width/height 必须为正整数');
  }
  if (typeof deviceScaleFactor !== 'number' || !Number.isFinite(deviceScaleFactor) || deviceScaleFactor <= 0) {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.viewport.deviceScaleFactor 必须为正有限数值');
  }
  return { width, height, deviceScaleFactor };
}

function positiveIntegerOption(value, label, driver, fallback = undefined) {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    driverFail(driver, 'invalid-option', `${label} 必需且为正整数`);
  }
  if (!Number.isInteger(value) || value <= 0) {
    driverFail(driver, 'invalid-option', `${label} 必须为正整数（收到 ${describeValue(value)}）`);
  }
  return value;
}

function normalizeDriveResult(raw, driver, gameId, arm) {
  const snap = strictSnapshotJson(raw);
  if (!snap.ok || !isPlainObject(snap.value)) {
    driverFail(
      driver,
      'invalid-output',
      `drivePage(${gameId}/${arm}) 必须返回严格 JSON 普通对象 { steps, flowError?, completedArm, expectedSteps }${snap.ok ? '' : `：${summarizeSnapshotErrors(snap.errors)}`}`,
      { gameId, arm, errors: snap.errors.slice(0, 12) },
    );
  }
  const result = snap.value;
  for (const key of Object.keys(result)) {
    if (!PAGE_ERROR_DRIVE_RESULT_KEYS.includes(key)) {
      driverFail(driver, 'invalid-output', `drivePage(${gameId}/${arm}) 返回未知字段 ${key}（只接受 ${PAGE_ERROR_DRIVE_RESULT_KEYS.join(', ')}）`, { gameId, arm });
    }
  }
  if (!Array.isArray(result.steps)) {
    driverFail(driver, 'invalid-output', `drivePage(${gameId}/${arm}).steps 必须为数组`, { gameId, arm });
  }
  if (typeof result.completedArm !== 'boolean') {
    driverFail(driver, 'invalid-output', `drivePage(${gameId}/${arm}).completedArm 必须为布尔值`, { gameId, arm });
  }
  if (!Number.isInteger(result.expectedSteps) || result.expectedSteps < 0) {
    driverFail(driver, 'invalid-output', `drivePage(${gameId}/${arm}).expectedSteps 必须为非负整数`, { gameId, arm });
  }
  let flowError = null;
  if (hasOwn(result, 'flowError')) {
    if (result.flowError !== null && typeof result.flowError !== 'string') {
      driverFail(driver, 'invalid-output', `drivePage(${gameId}/${arm}).flowError 必须为 null 或字符串`, { gameId, arm });
    }
    flowError = result.flowError;
  }
  return {
    steps: result.steps,
    flowError,
    completedArm: result.completedArm,
    expectedSteps: result.expectedSteps,
  };
}

function validateAndFreezePageErrorEnvelope(envelope, driver) {
  const snap = strictSnapshotJson(envelope);
  if (!snap.ok) {
    driverFail(driver, 'invalid-output', `pageerror 巡检输出不是严格 JSON：${summarizeSnapshotErrors(snap.errors)}`, {
      errors: snap.errors.slice(0, 12),
    });
  }
  let built;
  try {
    built = buildM2PageErrorSection(snap.value);
  } catch (error) {
    driverFail(driver, 'pageerror-sweep-builder-threw', `M349 buildM2PageErrorSection 抛错：${safeErrorMessage(error)}`);
  }
  if (!built || built.ok !== true) {
    const errors = built && Array.isArray(built.errors) ? built.errors.slice(0, 24) : [];
    const firstCode = errors[0] && typeof errors[0].code === 'string' ? errors[0].code : 'invalid-input';
    driverFail(
      driver,
      'pageerror-sweep-invalid',
      `M349 builder 拒绝 pageerror 原始 traces（${firstCode}）：${errors.slice(0, 8).map((e) => `${e.code}@${e.path}`).join(', ')}`,
      { errors },
    );
  }
  const section = built.section;
  if (!isPlainObject(section)) {
    driverFail(driver, 'invalid-output', 'M349 builder 未返回 section 对象');
  }
  if (Array.isArray(section.missingGames) && section.missingGames.length > 0) {
    driverFail(
      driver,
      'pageerror-sweep-incomplete',
      `9 款 pageerror 巡检未闭合（missing = unknown，不判绿）：${section.missingGames.join(', ')}`,
      { missingGames: section.missingGames.slice(), missingReasons: section.missingReasons },
    );
  }
  if (section.allZero !== true) {
    driverFail(
      driver,
      'pageerror-sweep-not-green',
      '9 款 pageerror 巡检计数非零（pageerror / non-favicon 404 / unhandled rejection / 白屏 / crash 必须全 0）',
      {
        pageErrorsTotal: section.pageErrorsTotal,
        nonFavicon404Total: section.nonFavicon404Total,
        unhandledRejectionsTotal: section.unhandledRejectionsTotal,
        whiteScreenCount: section.whiteScreenCount,
        crashCount: section.crashCount,
      },
    );
  }
  return deepFreeze(snap.value);
}

// M385: the default pageerror sweep driver runs the M372 sweep-safe
// trajectories (getSweepSteps), not the shared GAME_STEPS that buildGameSpec
// returns: boxhead waits for any declared adaptive-quality tier width
// (tier0-only #stage[width="390"] can time out on local/headless Chrome) and
// crossy-road ends on the paused #pause overlay without clicking standalone
// #pause-exit (exitToHub -> history.back() to about:blank in a fresh context).
// Entry / readySelector / metadata still come from buildGameSpec so the URL and
// ready wait stay identical to the M343 spec; steps are fresh validated copies
// and a missing/invalid sweep trajectory fails closed.
function buildSweepGameSpec(gameId) {
  const spec = buildGameSpec(gameId);
  const steps = getSweepSteps(gameId).map((step) => ({ ...step }));
  assertValidSteps(gameId, steps);
  return { ...spec, steps, baseStepCount: steps.length, extendedStepCount: steps.length };
}

function makeDefaultPageErrorDriver(publicOptions) {
  return async function defaultPageErrorGameDriver({ page, gameId, options }) {
    const spec = buildSweepGameSpec(gameId);
    const base = String(options.serverUrl).replace(/\/+$/, '');
    const url = `${base}/${gameId}/${spec.entry}`;
    const steps = [];
    let flowError = null;
    try {
      try {
        await page.goto(url, { waitUntil: 'load', timeout: options.gotoTimeoutMs });
      } catch (error) {
        throw new Error(`goto(${gameId}) 失败：${safeErrorMessage(error)}`);
      }
      await page.waitForTimeout(options.readyWaitMs);
      if (typeof spec.readySelector === 'string' && spec.readySelector) {
        try {
          await page.waitForSelector(spec.readySelector, { state: 'visible', timeout: options.readySelectorTimeoutMs });
        } catch (error) {
          if (typeof publicOptions.log === 'function') {
            publicOptions.log(`[m2-drivers] pageerror sweep ready wait failed game=${gameId}: ${safeErrorMessage(error)}`);
          }
        }
      }
      for (let i = 0; i < spec.steps.length; i += 1) {
        const stepSpec = spec.steps[i];
        const rec = { index: i, name: stepSpec.name, action: stepSpec.action, ok: true };
        try {
          await executeStepAction(page, stepSpec, options.stepTimeoutMs);
        } catch (error) {
          rec.ok = false;
          rec.error = { message: clipMessage(safeErrorMessage(error), 500) };
          if (typeof publicOptions.log === 'function') {
            publicOptions.log(`[m2-drivers] pageerror sweep step failed game=${gameId} step=${stepSpec.name}: ${rec.error.message}`);
          }
        }
        steps.push(rec);
      }
    } catch (error) {
      flowError = clipMessage(error && error.stack ? error.stack : safeErrorMessage(error), 800);
    }
    const completedArm = flowError === null && steps.length === spec.steps.length;
    return {
      steps,
      flowError,
      completedArm,
      expectedSteps: spec.steps.length,
    };
  };
}

async function pageErrorSweepDriver(state, ctx) {
  const driver = 'runPageErrorSweep';
  const cfg = readConfigObject(getSection(state, 'pageErrorSweep', driver), driver, 'deps.pageErrorSweep', PAGE_ERROR_SWEEP_KEYS, FORBIDDEN_THRESHOLD_KEYS);
  const games = resolveSweepGames(cfg.games, ctx, driver);
  const arms = resolveSweepArms(cfg.arms, driver);
  const hasRunner = hasOwn(cfg, 'runner');
  if (hasRunner && typeof cfg.runner !== 'function') {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.runner 若提供必须为函数');
  }

  if (hasRunner) {
    const input = {};
    for (const key of Object.keys(cfg)) {
      if (key === 'runner') continue;
      Object.defineProperty(input, key, { value: cfg[key], enumerable: true, writable: true, configurable: true });
    }
    input.games = games.slice();
    input.arms = arms.slice();
    let raw;
    try {
      raw = await cfg.runner(input, ctx);
    } catch (error) {
      driverFail(driver, 'pageerror-sweep-driver-threw', `注入的 pageErrorSweep runner 抛错：${safeErrorMessage(error)}`);
    }
    const snap = strictSnapshotJson(raw);
    if (!snap.ok) {
      driverFail(driver, 'invalid-output', `pageErrorSweep runner 返回值不是严格 JSON：${summarizeSnapshotErrors(snap.errors)}`, {
        errors: snap.errors.slice(0, 12),
      });
    }
    if (Array.isArray(snap.value)) {
      return validateAndFreezePageErrorEnvelope({
        schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
        traces: snap.value,
      }, driver);
    }
    if (!isPlainObject(snap.value) || !Array.isArray(snap.value.traces)) {
      driverFail(driver, 'invalid-output', 'pageErrorSweep runner 必须返回 traces 数组或 { schemaVersion?, traces } 封套');
    }
    const schemaVersion = hasOwn(snap.value, 'schemaVersion')
      ? snap.value.schemaVersion
      : M2_PAGEERROR_SWEEP_SCHEMA_VERSION;
    return validateAndFreezePageErrorEnvelope({ schemaVersion, traces: snap.value.traces }, driver);
  }

  const hasNewContext = hasOwn(cfg, 'newContext');
  const hasBrowser = hasOwn(cfg, 'browser');
  if (hasNewContext && hasBrowser) {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep 只可提供 browser 或 newContext 之一');
  }
  let newContext = null;
  if (hasNewContext) {
    if (typeof cfg.newContext !== 'function') driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.newContext 必须为函数');
    newContext = cfg.newContext;
  } else if (hasBrowser) {
    const browser = cfg.browser;
    let fn;
    try {
      fn = browser && typeof browser === 'object' ? browser.newContext : undefined;
    } catch (error) {
      driverFail(driver, 'invalid-option', `deps.pageErrorSweep.browser.newContext 无法读取：${safeErrorMessage(error)}`);
    }
    if (typeof fn !== 'function') {
      driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.browser 必须提供 newContext() 函数（Playwright-shaped 注入）');
    }
    newContext = (opts) => fn.call(browser, opts);
  } else {
    driverFail(driver, 'missing-dependency', 'deps.pageErrorSweep 需要注入 browser/newContext（Playwright-shaped）或 runner；默认不启动 Chrome');
  }

  let drivePage = null;
  if (hasOwn(cfg, 'drivePage')) {
    if (typeof cfg.drivePage !== 'function') driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.drivePage 必须为函数');
    drivePage = cfg.drivePage;
  }
  const viewport = resolveSweepViewport(cfg.viewport, driver);
  const stepTimeoutMs = positiveIntegerOption(cfg.stepTimeoutMs, 'deps.pageErrorSweep.stepTimeoutMs', driver, DEFAULT_STEP_TIMEOUT_MS);
  const gotoTimeoutMs = positiveIntegerOption(cfg.gotoTimeoutMs, 'deps.pageErrorSweep.gotoTimeoutMs', driver, DEFAULT_GOTO_TIMEOUT_MS);
  const readySelectorTimeoutMs = positiveIntegerOption(
    cfg.readySelectorTimeoutMs,
    'deps.pageErrorSweep.readySelectorTimeoutMs',
    driver,
    DEFAULT_READY_SELECTOR_TIMEOUT_MS,
  );
  const readyWaitMs = hasOwn(cfg, 'readyWaitMs') ? cfg.readyWaitMs : DEFAULT_READY_WAIT_MS;
  if (!Number.isInteger(readyWaitMs) || readyWaitMs < 0) {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.readyWaitMs 必须为非负整数');
  }
  if (hasOwn(cfg, 'log') && typeof cfg.log !== 'function') {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.log 若提供必须为函数');
  }
  if (hasOwn(cfg, 'evaluate') && typeof cfg.evaluate !== 'function') {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.evaluate 若提供必须为函数');
  }
  let maxEvents;
  if (hasOwn(cfg, 'maxEvents')) {
    if (!Number.isInteger(cfg.maxEvents) || cfg.maxEvents < 1) {
      driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.maxEvents 若提供必须为 >= 1 的安全整数');
    }
    maxEvents = cfg.maxEvents;
  }
  let whiteScreen;
  if (hasOwn(cfg, 'whiteScreen')) {
    whiteScreen = readConfigObject(cfg.whiteScreen, driver, 'deps.pageErrorSweep.whiteScreen', ['minTextChars', 'minElementCount']);
  }
  if (hasOwn(cfg, 'serverUrl') && (typeof cfg.serverUrl !== 'string' || cfg.serverUrl.trim().length === 0)) {
    driverFail(driver, 'invalid-option', 'deps.pageErrorSweep.serverUrl 若提供必须为非空字符串');
  }

  const publicOptions = {
    games: games.slice(),
    arms: arms.slice(),
    viewport: { ...viewport },
    serverUrl: hasOwn(cfg, 'serverUrl') ? cfg.serverUrl : null,
    stepTimeoutMs,
    gotoTimeoutMs,
    readySelectorTimeoutMs,
    readyWaitMs,
    maxEvents: maxEvents === undefined ? null : maxEvents,
    whiteScreen: whiteScreen === undefined ? null : { ...whiteScreen },
    log: hasOwn(cfg, 'log') ? cfg.log : null,
  };

  if (drivePage === null) {
    if (!arms.every((arm) => arm === D_NATIVE)) {
      driverFail(
        driver,
        'pageerror-sweep-arm-unsupported-by-default',
        `默认轨迹驱动只如实驱动 native 臂；请求臂 ${arms.join(', ')} 必须注入 drivePage（禁止把 native 页面标成其它臂）`,
      );
    }
    if (!hasOwn(cfg, 'serverUrl')) {
      driverFail(driver, 'missing-dependency', '默认轨迹驱动需要 deps.pageErrorSweep.serverUrl（或注入 drivePage）');
    }
    drivePage = makeDefaultPageErrorDriver(publicOptions);
  }

  const collectorOptionsBase = {};
  if (hasOwn(cfg, 'evaluate')) collectorOptionsBase.evaluate = cfg.evaluate;
  if (maxEvents !== undefined) collectorOptionsBase.maxEvents = maxEvents;
  if (whiteScreen !== undefined) collectorOptionsBase.whiteScreen = whiteScreen;

  const traces = [];
  for (const gameId of games) {
    for (const arm of arms) {
      let context = null;
      let collector = null;
      try {
        try {
          context = await newContext({
            viewport: { width: viewport.width, height: viewport.height },
            deviceScaleFactor: viewport.deviceScaleFactor,
          });
        } catch (error) {
          driverFail(driver, 'pageerror-sweep-context-threw', `newContext(${gameId}/${arm}) 抛错：${safeErrorMessage(error)}`);
        }
        if (!context || typeof context.newPage !== 'function') {
          driverFail(driver, 'pageerror-sweep-context-invalid', `newContext(${gameId}/${arm}) 未返回带 newPage() 的 context`);
        }
        let page;
        try {
          page = await context.newPage();
        } catch (error) {
          driverFail(driver, 'pageerror-sweep-page-threw', `newPage(${gameId}/${arm}) 抛错：${safeErrorMessage(error)}`);
        }
        if (!page || typeof page !== 'object') {
          driverFail(driver, 'pageerror-sweep-page-invalid', `newPage(${gameId}/${arm}) 返回非法 page`);
        }
        try {
          collector = await attachPageErrorCollector(page, { ...collectorOptionsBase, context });
        } catch (error) {
          driverFail(driver, 'pageerror-sweep-collector-threw', `M356 attachPageErrorCollector(${gameId}/${arm}) 抛错：${safeErrorMessage(error)}`);
        }
        let rawDrive;
        try {
          rawDrive = await drivePage({ page, context, gameId, arm, ctx, options: publicOptions, collector });
        } catch (error) {
          driverFail(driver, 'pageerror-sweep-driver-threw', `pageErrorSweep 驱动 (${gameId}/${arm}) 抛错：${safeErrorMessage(error)}`);
        }
        const driveResult = normalizeDriveResult(rawDrive, driver, gameId, arm);
        let snapshot;
        try {
          snapshot = await collector.collect();
        } catch (error) {
          driverFail(driver, 'pageerror-sweep-collector-threw', `M356 collector.collect(${gameId}/${arm}) 抛错：${safeErrorMessage(error)}`);
        }
        if (!snapshot || !isPlainObject(snapshot.traceChannels)) {
          driverFail(driver, 'invalid-output', `M356 collector 快照缺少 traceChannels (${gameId}/${arm})`);
        }
        const trace = {
          gameId,
          arm,
          steps: driveResult.steps,
          flowError: driveResult.flowError,
          completedArm: driveResult.completedArm,
          expectedSteps: driveResult.expectedSteps,
        };
        for (const key of Object.keys(snapshot.traceChannels)) {
          Object.defineProperty(trace, key, {
            value: snapshot.traceChannels[key],
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        traces.push(trace);
      } finally {
        if (collector) {
          try { collector.detach(); } catch { /* best-effort cleanup; attach-time failures already rejected */ }
        }
        if (context && typeof context.close === 'function') {
          try { await context.close(); } catch { /* context close failure does not mask the primary outcome */ }
        }
      }
    }
  }
  return validateAndFreezePageErrorEnvelope({
    schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
    traces,
  }, driver);
}

// ---------------------------------------------------------------------------
// runCircuitDrill -> M340 node/window drill + M352 browser driver + M339 adapter
// ---------------------------------------------------------------------------

async function circuitDrillDriver(state, ctx) {
  const driver = 'runCircuitDrill';
  const cfg = readConfigObject(getSection(state, 'circuitDrill', driver), driver, 'deps.circuitDrill', CIRCUIT_DRILL_KEYS, CIRCUIT_FORBIDDEN_KEYS);

  let drillOptions;
  if (hasOwn(cfg, 'drillOptions')) {
    drillOptions = readConfigObject(
      cfg.drillOptions,
      driver,
      'deps.circuitDrill.drillOptions',
      CIRCUIT_DRILL_OPTION_KEYS,
      CIRCUIT_FORBIDDEN_KEYS,
    );
  }

  let nodeResult;
  try {
    nodeResult = runNodeCircuitDrill(drillOptions === undefined ? {} : drillOptions);
  } catch (error) {
    driverFail(driver, 'circuit-drill-node-threw', `M340 runNodeCircuitDrill 抛错：${safeErrorMessage(error)}`);
  }
  const windowOptions = drillOptions !== undefined && hasOwn(drillOptions, 'forcedReasonCode')
    ? { forcedReasonCode: drillOptions.forcedReasonCode }
    : {};
  let windowResult;
  try {
    windowResult = runWindowResetDrill(windowOptions);
  } catch (error) {
    driverFail(driver, 'circuit-drill-window-threw', `M340 runWindowResetDrill 抛错：${safeErrorMessage(error)}`);
  }

  if (hasOwn(cfg, 'browser')) {
    const browserOpt = cfg.browser;
    let newContextFn;
    try {
      newContextFn = browserOpt !== null && (typeof browserOpt === 'object' || typeof browserOpt === 'function')
        ? browserOpt.newContext
        : undefined;
    } catch (error) {
      driverFail(driver, 'invalid-option', `deps.circuitDrill.browser.newContext 无法读取：${safeErrorMessage(error)}`);
    }
    if (browserOpt === null || typeof newContextFn !== 'function') {
      driverFail(driver, 'invalid-option', 'deps.circuitDrill.browser 若提供必须为带 newContext() 的 Playwright-shaped 注入对象');
    }
  }
  if (hasOwn(cfg, 'chromium')) {
    const chromiumOpt = cfg.chromium;
    let launchFn;
    try {
      launchFn = chromiumOpt !== null && (typeof chromiumOpt === 'object' || typeof chromiumOpt === 'function')
        ? chromiumOpt.launch
        : undefined;
    } catch (error) {
      driverFail(driver, 'invalid-option', `deps.circuitDrill.chromium.launch 无法读取：${safeErrorMessage(error)}`);
    }
    if (chromiumOpt === null || typeof launchFn !== 'function') {
      driverFail(driver, 'invalid-option', 'deps.circuitDrill.chromium 若提供必须为带 launch() 的注入对象');
    }
  }
  if (hasOwn(cfg, 'realBrowser') && typeof cfg.realBrowser !== 'boolean') {
    driverFail(driver, 'invalid-option', 'deps.circuitDrill.realBrowser 若提供必须为布尔值');
  }
  for (const key of ['launchBrowser', 'loadChromium', 'log', 'now']) {
    if (hasOwn(cfg, key) && typeof cfg[key] !== 'function') {
      driverFail(driver, 'invalid-option', `deps.circuitDrill.${key} 若提供必须为函数`);
    }
  }
  for (const key of ['teamDir', 'typoraRoot', 'cwd', 'auditRoot', 'chromePath']) {
    if (hasOwn(cfg, key) && (typeof cfg[key] !== 'string' || cfg[key].length === 0)) {
      driverFail(driver, 'invalid-option', `deps.circuitDrill.${key} 若提供必须为非空字符串`);
    }
  }
  if (hasOwn(cfg, 'slot') && !isPlainObject(cfg.slot)) {
    driverFail(driver, 'invalid-option', 'deps.circuitDrill.slot 若提供必须为普通对象');
  }

  // Mirror M352 isBrowserArmRequested(): only a genuine browser request goes
  // to the real M352 driver. With no request the default stays the M340
  // runBrowserCircuitDrill({}) not-run arm (never launches Chrome, and carries
  // no null environment field that M354 would reject).
  const browserRequested = (() => {
    if (cfg.realBrowser === true) return true;
    if (hasOwn(cfg, 'browser') && cfg.browser !== undefined && cfg.browser !== null) return true;
    if (hasOwn(cfg, 'chromium') && cfg.chromium !== undefined && cfg.chromium !== null) return true;
    if (typeof cfg.launchBrowser === 'function' || typeof cfg.loadChromium === 'function') return true;
    if (isPlainObject(cfg.slot) && typeof cfg.slot.teamDir === 'string' && cfg.slot.teamDir.length > 0) return true;
    if (typeof cfg.teamDir === 'string' && cfg.teamDir.length > 0) return true;
    if (typeof cfg.typoraRoot === 'string' && cfg.typoraRoot.length > 0) return true;
    return false;
  })();

  const hasBrowserDriver = hasOwn(cfg, 'browserDriver');
  const hasDrivePage = hasOwn(cfg, 'drivePage');
  if (hasBrowserDriver && typeof cfg.browserDriver !== 'function') {
    driverFail(driver, 'invalid-option', 'deps.circuitDrill.browserDriver 若提供必须为函数');
  }
  if (hasDrivePage && typeof cfg.drivePage !== 'function') {
    driverFail(driver, 'invalid-option', 'deps.circuitDrill.drivePage 若提供必须为函数');
  }
  if (hasBrowserDriver && hasDrivePage) {
    driverFail(driver, 'invalid-option', 'deps.circuitDrill 只可提供 browserDriver 或 drivePage 之一');
  }

  const forwardOptions = {};
  for (const key of Object.keys(cfg)) {
    if (key === 'browserDriver' || key === 'drivePage') continue;
    const value = key === 'drillOptions' ? drillOptions : cfg[key];
    Object.defineProperty(forwardOptions, key, { value, enumerable: true, writable: true, configurable: true });
  }

  let browserResult;
  if (hasBrowserDriver) {
    let raw;
    try {
      raw = await cfg.browserDriver(forwardOptions, ctx);
    } catch (error) {
      driverFail(driver, 'circuit-drill-browser-threw', `注入的 browserDriver 抛错：${safeErrorMessage(error)}`);
    }
    const snap = strictSnapshotJson(raw);
    if (!snap.ok || !isPlainObject(snap.value)) {
      driverFail(
        driver,
        'invalid-output',
        `browserDriver 必须返回严格 JSON 普通对象（circuit-drill/1 浏览器臂结果）${snap.ok ? '' : `：${summarizeSnapshotErrors(snap.errors)}`}`,
        { errors: snap.errors.slice(0, 12) },
      );
    }
    if (snap.value.requested !== true) {
      driverFail(driver, 'circuit-drill-browser-not-requested', 'browserDriver 已配置但结果 requested !== true（未驱动的浏览器臂不得冒充通过）');
    }
    browserResult = snap.value;
  } else if (hasDrivePage) {
    try {
      browserResult = await runBrowserCircuitDrill({ drivePage: cfg.drivePage });
    } catch (error) {
      driverFail(driver, 'circuit-drill-browser-threw', `M340 runBrowserCircuitDrill(drivePage) 抛错：${safeErrorMessage(error)}`);
    }
    browserResult = stripDrivePageChecksPlaceholder(browserResult);
  } else if (!browserRequested) {
    // Default: no browser arm requested -> M340 fail-closed not-run (never
    // resolves Playwright, never launches Chrome, never touches slots).
    try {
      browserResult = await runBrowserCircuitDrill({});
    } catch (error) {
      driverFail(driver, 'circuit-drill-browser-threw', `M340 runBrowserCircuitDrill({}) 抛错：${safeErrorMessage(error)}`);
    }
  } else {
    try {
      browserResult = await runCircuitDrillBrowserDriver(forwardOptions);
    } catch (error) {
      driverFail(driver, 'circuit-drill-browser-threw', `M352 runCircuitDrillBrowserDriver 抛错：${safeErrorMessage(error)}`);
    }
  }

  let section;
  try {
    section = buildCircuitDrillSection(nodeResult, windowResult, browserResult);
  } catch (error) {
    driverFail(driver, 'circuit-drill-section-threw', `M340 buildCircuitDrillSection 抛错：${safeErrorMessage(error)}`);
  }
  if (!isPlainObject(section) || !isPlainObject(section.summary) || section.summary.overallOk !== true) {
    const summary = isPlainObject(section) && isPlainObject(section.summary) ? section.summary : null;
    driverFail(
      driver,
      'circuit-drill-not-green',
      `circuit-drill/1 未全绿（overallOk !== true）：failedChecks=${summary && Array.isArray(summary.failedChecks) ? summary.failedChecks.join(', ') : 'unknown'} browserStatus=${summary ? describeValue(summary.browserStatus) : 'unknown'}`,
      {
        summary: summary ? strictSnapshotJson(summary).value : null,
        browserStatus: summary ? summary.browserStatus : null,
      },
    );
  }
  let flat;
  try {
    flat = toM2FormalCircuitSection(section);
  } catch (error) {
    driverFail(driver, 'circuit-drill-invalid', `M339 toM2FormalCircuitSection 抛错：${safeErrorMessage(error)}`);
  }
  if (flat === null) {
    driverFail(driver, 'circuit-drill-not-green', 'M339 toM2FormalCircuitSection 拒绝该 circuit-drill/1 段（探针跳过/浏览器臂非法/内部矛盾）');
  }
  const snap = strictSnapshotJson(section);
  if (!snap.ok) {
    driverFail(driver, 'invalid-output', `circuit-drill/1 段不是严格 JSON：${summarizeSnapshotErrors(snap.errors)}`, {
      errors: snap.errors.slice(0, 12),
    });
  }
  return deepFreeze(snap.value);
}

// ---------------------------------------------------------------------------
// readOuterMeta -> raw object / JSON file path, strict single-read snapshot
// ---------------------------------------------------------------------------

function readOuterMetaFromPath(state, filePath, driver) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    driverFail(driver, 'outer-meta-read-failed', `读取 outerMeta JSON 文件失败（${JSON.stringify(filePath)}）：${safeErrorMessage(error)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    driverFail(driver, 'outer-meta-parse-failed', `outerMeta JSON 解析失败（${JSON.stringify(filePath)}）：${safeErrorMessage(error)}`);
  }
  return parsed;
}

async function readOuterMetaDriver(state) {
  const driver = 'readOuterMeta';
  let raw;
  if (state.outerMetaPath !== undefined) {
    raw = readOuterMetaFromPath(state, state.outerMetaPath, driver);
  } else if (state.outerMeta !== undefined) {
    if (typeof state.outerMeta === 'string') {
      raw = readOuterMetaFromPath(state, state.outerMeta, driver);
    } else {
      raw = state.outerMeta;
    }
  } else {
    driverFail(driver, 'missing-dependency', '缺少 deps.outerMeta 对象或 deps.outerMetaPath JSON 路径（禁止伪造窗口 outerMeta）');
  }
  const snap = strictSnapshotJson(raw);
  if (!snap.ok) {
    driverFail(driver, 'outer-meta-invalid', `raw outerMeta 不是严格 JSON 对象：${summarizeSnapshotErrors(snap.errors)}`, {
      errors: snap.errors.slice(0, 12),
    });
  }
  if (!isPlainObject(snap.value)) {
    driverFail(driver, 'outer-meta-invalid', `raw outerMeta 必须为 JSON 普通对象（收到 ${describeValue(snap.value)}）`);
  }
  return deepFreeze(snap.value);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

function invalidDeps(message, details = null) {
  throw new M2FormalWindowDriverError('invalid-deps', FACTORY_NAME, message, details);
}

export function createM2FormalWindowDrivers(deps = {}) {
  const source = deps === undefined ? {} : deps;
  if (!isPlainObject(source)) {
    invalidDeps(`deps 必须为普通对象（收到 ${describeValue(deps)}）`);
  }
  let keys;
  try {
    keys = Object.keys(source);
  } catch (error) {
    invalidDeps(`deps 键无法枚举：${safeErrorMessage(error)}`);
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(source);
  } catch {
    symbols = [];
  }
  if (symbols.length > 0) invalidDeps('deps 含 symbol 键（拒绝非规范配置）');

  const sections = {};
  let outerMeta;
  let outerMetaPath;
  for (const key of keys) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      invalidDeps(`未知 deps 字段 ${key}（只接受 ${TOP_LEVEL_KEYS.join(', ')}）`);
    }
    let value;
    try {
      value = source[key];
    } catch (error) {
      invalidDeps(`deps.${key} 无法读取：${safeErrorMessage(error)}`);
    }
    if (value === undefined) continue;
    if (SECTION_KEYS.includes(key)) {
      if (!isPlainObject(value)) invalidDeps(`deps.${key} 必须为普通对象（收到 ${describeValue(value)}）`);
      sections[key] = value;
      continue;
    }
    if (key === 'outerMeta') {
      if (typeof value === 'string') {
        if (value.trim().length === 0) invalidDeps('deps.outerMeta 路径字符串不能为空');
        outerMeta = value;
      } else if (isPlainObject(value)) {
        outerMeta = value;
      } else {
        invalidDeps(`deps.outerMeta 必须为 raw outerMeta 普通对象或 JSON 文件路径字符串（收到 ${describeValue(value)}）`);
      }
      continue;
    }
    if (key === 'outerMetaPath') {
      if (typeof value !== 'string' || value.trim().length === 0) {
        invalidDeps('deps.outerMetaPath 必须为非空 JSON 文件路径字符串');
      }
      outerMetaPath = value;
    }
  }
  if (outerMeta !== undefined && outerMetaPath !== undefined) {
    invalidDeps('deps.outerMeta 与 deps.outerMetaPath 只能提供其一（拒绝矛盾 outerMeta 来源）');
  }

  const state = Object.freeze({ sections: Object.freeze(sections), outerMeta, outerMetaPath });
  const drivers = {
    prepareWindow: (ctx) => prepareWindowDriver(state, ctx),
    runColdDeckArm: (ctx) => coldDeckArmDriver(state, ctx),
    runOptinDual: (ctx) => optinDualDriver(state, ctx),
    runPageErrorSweep: (ctx) => pageErrorSweepDriver(state, ctx),
    runCircuitDrill: (ctx) => circuitDrillDriver(state, ctx),
    readOuterMeta: () => readOuterMetaDriver(state),
  };
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    if (typeof drivers[name] !== 'function') {
      invalidDeps(`内部错误：缺少驱动 ${name}`);
    }
  }
  return Object.freeze(drivers);
}

export const M2_FORMAL_WINDOW_DRIVERS = Object.freeze({
  schemaVersion: M2_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION,
  kind: M2_FORMAL_WINDOW_DRIVERS_KIND,
  driverNames: M2_FORMAL_WINDOW_DRIVER_NAMES,
  driverPhaseMap: M2_FORMAL_WINDOW_DRIVER_PHASE_MAP,
  preferredGames: Object.freeze([...M2_FORMAL_PREFERRED_GAMES]),
  games: Object.freeze([...M2_FORMAL_GAMES]),
});
