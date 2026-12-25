// M360: M2 formal single-window run orchestrator (audit-m2-window-orchestrator/1).
//
// Why this module exists (M338 step 7 / ADR-024 ruling 4 / docs/06 §4):
//   The formal M2 gate must be measured in ONE clean window: cold-deck timing
//   ABBA + P0 opt-in dual-run + 9-game pageErrors sweep + circuit drill, bound
//   to the same window's outerMeta and carried through
//   M354 assembly -> M346 producer -> M339 evaluator. The arm modules exist
//   (M343/M344/M349/M352/M340/M354/M346/M339); this module wires the phase
//   order, the single-window outerMeta binding, the state machine and the
//   fail-closed structured report.
//
// What this module is / is not
// ----------------------------
//   - Pure JS, browser-safe: no node:* imports, no DOM access, no file writes,
//     no browser launch, no reports/ writes, no lock/slot handling. Everything
//     time/browser/host specific is injected by the caller:
//       drivers: {
//         prepareWindow,      // pre-lock prep (outside the window): build
//                             // bundles/fixtures outside the lock, return
//                             // { environment, evidenceLayers, disclosure,
//                             //   tierCounts? }
//         runColdDeckArm,     // in-window timing ABBA: return raw samples
//                             // ({ samples, approvals? } or samples[]) for
//                             // M344 buildColdDeckTimingReport
//         runOptinDual,       // in-window P0 dual-run: return the M343
//                             // m2-optin-local-dual-run/1 run report whose
//                             // p0 is the m2-dom-p0-optin/1 arm report
//         runPageErrorSweep,  // in-window 9-game sweep: return raw traces
//                             // (array or { schemaVersion?, traces }) for
//                             // M349 buildM2PageErrorSection
//         runCircuitDrill,    // in-window circuit drill: return the M340/
//                             // M352 circuit-drill/1 section (or an M339 flat
//                             // circuitDrill node)
//         readOuterMeta,      // after the window: return the raw outerMeta
//                             // written by the outer wrapper
//       }
//     Each driver receives the frozen context
//       { windowId, phaseId, inWindow, timeoutMs, games: { preferred, sweep } }.
//   - The orchestrator never fabricates window evidence or measurements.
//     Every driver output is snapshotted once with a strict JSON clone
//     (non-plain objects, getters that throw, NaN/Infinity, undefined, cycles,
//     dangerous keys, sparse arrays are invalid output) and then validated:
//     missing drivers, throwing drivers, per-phase timeout, red/incomplete
//     arms, invalid outerMeta, self-report conflicts and cross-window
//     mismatches all fail the phase and fail closed (no bundle, no report, no
//     verdict, overallPass=false). No phase can be skipped, repeated or
//     continued after a failure.
//   - Hard gates stay locked: threshold / window-policy options are rejected
//     (and so are driver-supplied thresholds), and the cold-deck arm report is
//     built without any caller threshold overrides. The output decision is
//     always the live M339 evaluator verdict; a probe of the producer's
//     embedded verdict is cross-checked against an independent evaluator call.
//
// Phase order (strict):
//   0 pre-lock-prep      prepareWindow     outside the lock: companions
//   1 timing-abba        runColdDeckArm    [window] cold-deck ABBA samples
//   2 p0-dual-run        runOptinDual      [window] M343 report -> p0 arm report
//   3 pageerror-sweep    runPageErrorSweep [window] 9-game traces -> M349 section
//   4 circuit-drill      runCircuitDrill   [window] circuit-drill/1 or flat node
//   5 outer-meta         readOuterMeta     evaluateCleanWindow + self-report
//                                          conflict + 27-field outerMeta shape
//   6 cold-deck-binding  (internal)        M344 report built with THIS outerMeta
//                                          (outerMetaCheck + sampleCounts binding)
//   7 bundle-assembly    (internal)        M354 assembleM2FormalMeasurementBundle
//   8 producer           (internal)        M346 produceM2FormalGateReport
//   9 evaluator          (internal)        M339 evaluateM2FormalGateReport +
//                                          producer verdict cross-check
//
// Entry points:
//   buildM2WindowPlan(options)        deterministic plan; never invokes a driver
//   createM2WindowStateMachine(plan)  strict phase state machine
//   runM2FormalWindow(options)        defaults to dry-run (plan only, no driver
//                                     invoked); dryRun:false executes the
//                                     injected drivers
//   verifyWindowOuterMeta(outerMeta)  pure outerMeta verification summary
//
// Output: deeply frozen structured report. In executed mode `ok` is true only
// when every phase passed (the formal decision lives in `verdict.formalPass` /
// `formalPass` / `overallPass`); a failed run returns bundle/report/verdict
// null. Dry-run returns the plan only (executed=false, overallPass=false).

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_THRESHOLDS,
  toM2FormalCircuitSection,
} from './formal-gate-schema.mjs';
import {
  buildColdDeckTimingReport,
  validateColdDeckOuterMeta,
  COLD_DECK_MIN_PER_ARM,
} from './cold-deck-timing.mjs';
import { buildM2PageErrorSection } from './pageerror-formal.mjs';
import { assembleM2FormalMeasurementBundle } from './formal-bundle-assembly.mjs';
import { produceM2FormalGateReport } from './formal-gate-producer.mjs';
import { evaluateM2FormalGateReport } from './formal-gate-evaluator.mjs';

export const M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION = 'audit-m2-window-orchestrator/1';
export const M2_WINDOW_ORCHESTRATOR_KIND = 'audit-m2-window-orchestrator';
export const M2_WINDOW_PLAN_SCHEMA_VERSION = 'audit-m2-window-plan/1';
export const M2_WINDOW_PLAN_KIND = 'audit-m2-window-plan';
export const M2_WINDOW_STATE_SCHEMA_VERSION = 'audit-m2-window-state/1';
export const M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS = 300000;
export const M2_WINDOW_DEFAULT_WINDOW_ID = 'm2-formal-window';

const RAW_PHASES = [
  {
    id: 'pre-lock-prep',
    order: 0,
    group: 'pre-window',
    inWindow: false,
    driver: 'prepareWindow',
    dependsOn: [],
    output: 'companions: environment / evidenceLayers / disclosure / optional tierCounts',
    description: '预锁准备（锁外）：由调用方驱动在锁外构建 bundle/夹具并产出现实环境 manifest（不得携带窗口/阈值/臂数据）',
  },
  {
    id: 'timing-abba',
    order: 1,
    group: 'window',
    inWindow: true,
    driver: 'runColdDeckArm',
    dependsOn: ['pre-lock-prep'],
    output: 'cold-deck raw samples (audit/native ABBA) + optional approvals',
    description: '窗内 timing ABBA：冷卡组双臂 ABBA 采样原始 records（M344 统计与阈值裁决留给 cold-deck-binding）',
  },
  {
    id: 'p0-dual-run',
    order: 2,
    group: 'window',
    inWindow: true,
    driver: 'runOptinDual',
    dependsOn: ['timing-abba'],
    output: 'M343 m2-optin-local-dual-run/1 run report -> p0 m2-dom-p0-optin/1 arm report',
    description: '窗内 P0 dual-run：同源码 native/opt-in ABBA 双跑（M343 本地 runner 报告；提取 p0 臂报告供 M354 装配）',
  },
  {
    id: 'pageerror-sweep',
    order: 3,
    group: 'window',
    inWindow: true,
    driver: 'runPageErrorSweep',
    dependsOn: ['p0-dual-run'],
    output: '9-game raw traces -> M349 pageErrors section',
    description: '窗内 9 款 pageerror/404/rejection/白屏/crash 巡检：原始 traces 由 M349 builder 现场聚合，缺失 unknown 不判绿',
  },
  {
    id: 'circuit-drill',
    order: 4,
    group: 'window',
    inWindow: true,
    driver: 'runCircuitDrill',
    dependsOn: ['pageerror-sweep'],
    output: 'circuit-drill/1 section or M339 flat circuitDrill node',
    description: '窗内熔断/窗口复位/复杂度负例 drill（M340/M352 circuit-drill/1 段或 M339 扁平节；red/skip/degraded 拒绝）',
  },
  {
    id: 'outer-meta',
    order: 5,
    group: 'post-window',
    inWindow: false,
    driver: 'readOuterMeta',
    dependsOn: ['circuit-drill'],
    output: 'verified outerMeta snapshot (evaluateCleanWindow + self-report conflict + 27-field shape + same-window sampleCounts)',
    description: '窗后 outerMeta 读取/校验：evaluateCleanWindow 现场复核 + 自报冲突拒绝 + sampleCounts 与本窗冷卡组样本数同窗绑定',
  },
  {
    id: 'cold-deck-binding',
    order: 6,
    group: 'post-window',
    inWindow: false,
    driver: null,
    dependsOn: ['outer-meta', 'timing-abba'],
    output: 'M344 audit-m2-cold-deck-timing/1 report (outerMetaCheck bound to this window)',
    description: '同窗绑定：用本窗 outerMeta 构建 M344 冷卡组计时报告（ABBA/native/区间裁决/outerMetaCheck 全量复核）',
  },
  {
    id: 'bundle-assembly',
    order: 7,
    group: 'assembly',
    inWindow: false,
    driver: null,
    dependsOn: ['pre-lock-prep', 'cold-deck-binding', 'p0-dual-run', 'pageerror-sweep', 'circuit-drill'],
    output: 'audit-m2-measurement-bundle/1',
    description: 'M354 装配：audit-m2-measurement-bundle/1（四测量节 + 三伴随输入 + 可选 tierCounts）',
  },
  {
    id: 'producer',
    order: 8,
    group: 'assembly',
    inWindow: false,
    driver: null,
    dependsOn: ['bundle-assembly'],
    output: 'audit-m2-formal-gate-report/1 + schema + producer verdict',
    description: 'M346 producer：生成 audit-m2-formal-gate-report/1（现场复核 outerMeta 干净窗，不自报采信）',
  },
  {
    id: 'evaluator',
    order: 9,
    group: 'decision',
    inWindow: false,
    driver: null,
    dependsOn: ['producer'],
    output: 'audit-m2-formal-gate-verdict/1 (15 gates live adjudication + producer verdict cross-check)',
    description: 'M339 evaluator：独立现场裁决 15 门并与 producer 内嵌 verdict 交叉核对（不一致 fail-closed）',
  },
];

export const M2_WINDOW_PHASES = Object.freeze(RAW_PHASES.map((phase) => Object.freeze({
  ...phase,
  dependsOn: Object.freeze(phase.dependsOn.slice()),
})));

export const M2_WINDOW_PHASE_IDS = Object.freeze(M2_WINDOW_PHASES.map((phase) => phase.id));
export const M2_WINDOW_DRIVER_NAMES = Object.freeze(M2_WINDOW_PHASES
  .filter((phase) => typeof phase.driver === 'string')
  .map((phase) => phase.driver));
export const M2_WINDOW_DRIVER_PHASE_MAP = Object.freeze(M2_WINDOW_PHASES.reduce((acc, phase) => {
  if (typeof phase.driver === 'string') acc[phase.driver] = phase.id;
  return acc;
}, {}));
export const M2_WINDOW_IN_WINDOW_PHASE_IDS = Object.freeze(M2_WINDOW_PHASES
  .filter((phase) => phase.inWindow === true)
  .map((phase) => phase.id));

const LOCKED_THRESHOLDS_VIEW = Object.freeze({
  frameMs: Object.freeze({ target: M2_THRESHOLDS.frameMs.target, upper: M2_THRESHOLDS.frameMs.upper }),
  wallToSettled: Object.freeze({ target: M2_THRESHOLDS.wallToSettled.target, upper: M2_THRESHOLDS.wallToSettled.upper }),
});

const ALLOWED_OPTION_KEYS = Object.freeze(['drivers', 'windowId', 'phaseTimeoutMs', 'generatedAt', 'approvals', 'dryRun']);
const FORBIDDEN_OPTION_KEYS = Object.freeze(['thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts']);
const PREP_ALLOWED_KEYS = Object.freeze(['environment', 'evidenceLayers', 'disclosure', 'tierCounts']);
const PREP_FORBIDDEN_KEYS = Object.freeze([
  'outerMeta', 'windowValid', 'exclusiveWindow', 'windowValidChecks', 'windowValidFailedChecks',
  'thresholds', 'windowPolicy', 'policy', 'maxLoadPct', 'coldDeck', 'p0', 'pageErrors',
  'circuitDrill', 'intervalRuling', 'verdict', 'formalPass', 'overallPass',
]);
const TIMING_FORBIDDEN_KEYS = Object.freeze(['thresholds', 'maxLoadPct', 'requireOuterMeta', 'requireRunOrder', 'outerMeta', 'windowValid', 'exclusiveWindow']);
const FLAT_CIRCUIT_REQUIRED_KEYS = Object.freeze([
  'windowMs', 'pinThreshold', 'l3FallbackCount', 'pinnedToL3', 'pinnedAtFallback',
  'irAttemptsWhilePinned', 'offscreenUnpinVerified', 'pinnedAfterOffscreen', 'probeComplexity',
]);
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ---------------------------------------------------------------------------
// Small pure helpers (never throw on hostile input)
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

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function pushError(errors, code, path, message) {
  errors.push({
    source: 'window-orchestrator',
    code,
    path: path === undefined || path === '' ? '$' : path,
    message,
  });
}

function describeValidationErrors(errors) {
  return errors.map((e) => `${e.path}: ${e.message}`).join('; ').slice(0, 1200);
}

function ownFieldSafe(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  try {
    return { present: true, value: obj[key] };
  } catch {
    return { present: true, value: undefined, unreadable: true };
  }
}

// Strict JSON single-read snapshot: rejects non-finite numbers, undefined /
// functions / symbols / bigint, cycles, dangerous keys, throwing getters,
// sparse arrays, extra array properties and every object whose prototype is
// not Object.prototype (same discipline as M354 cloneStrictJson). Each field
// is read exactly once, so a stateful getter cannot flip values later.
function cloneStrict(value, path, errors, seen, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      pushError(errors, 'invalid-number', path || '$', `${path || '$'} 必须为有限数值（收到 ${describe(value)}）`);
      return undefined;
    }
    return value;
  }
  if (type !== 'object') {
    pushError(errors, 'invalid-type', path || '$', `${path || '$'} 必须为 JSON 值（收到 ${type}）`);
    return undefined;
  }
  if (depth > MAX_SNAPSHOT_DEPTH) {
    pushError(errors, 'too-deep', path || '$', `${path || '$'} 超过最大嵌套深度 ${MAX_SNAPSHOT_DEPTH}`);
    return undefined;
  }
  if (seen.has(value)) {
    pushError(errors, 'cyclic-input', path || '$', `${path || '$'} 存在循环引用（拒绝非 JSON 输入）`);
    return undefined;
  }
  seen.add(value);
  try {
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      pushError(errors, 'unreadable-field', path || '$', `${path || '$'} 无法判定数组形态`);
      return undefined;
    }
    let symbols = [];
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) {
      pushError(errors, 'unexpected-symbol-key', path || '$', `${path || '$'} 含 symbol 键（拒绝非 JSON 输入）`);
    }
    if (isArr) {
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        pushError(errors, 'unreadable-field', path || '$', `${path || '$'} 无法枚举数组键`);
        return undefined;
      }
      let len;
      try {
        len = value.length;
      } catch {
        pushError(errors, 'unreadable-field', path || '$', `${path || '$'} length 无法读取（getter/Proxy 抛错）`);
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
        pushError(errors, 'invalid-type', path || '$', `${path || '$'} 数组长度非法`);
        return undefined;
      }
      for (const key of keys) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
          pushError(errors, 'unexpected-field', `${path || ''}.${key}`, `${path || ''}.${key} 不是合法数组下标（拒绝额外属性）`);
        }
      }
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const itemPath = `${path || ''}[${i}]`;
        if (!hasOwn(value, i)) {
          pushError(errors, 'invalid-type', itemPath, `${itemPath} 不能为稀疏数组空洞`);
          out.push(null);
          continue;
        }
        let item;
        try {
          item = value[i];
        } catch {
          pushError(errors, 'unreadable-field', itemPath, `${itemPath} 无法读取（getter 抛错）`);
          out.push(null);
          continue;
        }
        const cloned = cloneStrict(item, itemPath, errors, seen, depth + 1);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isPlainObject(value)) {
      let protoName = 'unknown';
      try {
        const proto = Object.getPrototypeOf(value);
        protoName = proto === null ? 'null' : (proto && proto.constructor && proto.constructor.name) || 'custom';
      } catch {
        protoName = 'unreadable';
      }
      pushError(errors, 'non-plain-object', path || '$', `${path || '$'} 必须为普通对象（收到原型 ${protoName}；拒绝原型继承、Object.create(null) 与类实例）`);
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      pushError(errors, 'unreadable-field', path || '$', `${path || '$'} 无法枚举键`);
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      const childPath = path ? `${path}.${key}` : key;
      if (DANGEROUS_KEYS.has(key)) {
        pushError(errors, 'forbidden-key', childPath, `${childPath} 为不安全键名，拒绝输入`);
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch {
        pushError(errors, 'unreadable-field', childPath, `${childPath} 无法读取（getter 抛错）`);
        continue;
      }
      if (child === undefined) {
        pushError(errors, 'invalid-type', childPath, `${childPath} 不能为 undefined（非 JSON 值）`);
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

function strictSnapshot(value) {
  const errors = [];
  const clone = cloneStrict(value, '$', errors, new Set(), 0);
  if (errors.length > 0) return { ok: false, value: null, errors };
  return { ok: true, value: clone, errors };
}

// ---------------------------------------------------------------------------
// Plan generation (dry-run, deterministic, never invokes a driver)
// ---------------------------------------------------------------------------

export function buildM2WindowPlan(options = {}) {
  const errors = [];
  const warnings = [];
  let opts = {};
  if (options === undefined) {
    opts = {};
  } else if (isPlainObject(options)) {
    opts = options;
  } else {
    pushError(errors, 'invalid-options', '$', `orchestrator options 必须为普通对象（收到 ${describe(options)}）`);
  }

  // Capture the requested mode even when another option is invalid, so an
  // explicit dryRun:false always takes the fail-closed preflight path.
  let dryRun = true;
  if ((options === undefined || isPlainObject(options)) && hasOwn(options || {}, 'dryRun')) {
    const rawDry = ownFieldSafe(options || {}, 'dryRun');
    if (rawDry.present && typeof rawDry.value === 'boolean') dryRun = rawDry.value;
  }

  if (errors.length === 0) {
    let optionKeys = [];
    try {
      optionKeys = Object.keys(opts);
    } catch {
      pushError(errors, 'invalid-options', '$', 'options 键无法枚举（Proxy/getter 抛错）');
    }
    for (const key of optionKeys) {
      if (FORBIDDEN_OPTION_KEYS.includes(key)) {
        pushError(errors, 'threshold-override-rejected', key, `options.${key} 被拒绝：M2 硬门阈值/窗口策略锁定，不接受任何覆盖（硬门零放宽）`);
      } else if (!ALLOWED_OPTION_KEYS.includes(key)) {
        pushError(errors, 'unexpected-option', key, `未知 options 字段 ${key}（只接受 ${ALLOWED_OPTION_KEYS.join(', ')}）`);
      }
    }
  }

  let windowId = M2_WINDOW_DEFAULT_WINDOW_ID;
  if (errors.length === 0 && hasOwn(opts, 'windowId')) {
    const raw = ownFieldSafe(opts, 'windowId');
    if (!raw.present || typeof raw.value !== 'string' || raw.value.trim().length === 0) {
      pushError(errors, 'invalid-option', 'windowId', `windowId 必须为非空字符串（收到 ${describe(raw.value)}）`);
    } else {
      windowId = raw.value;
    }
  }

  let phaseTimeoutMs = M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS;
  if (errors.length === 0 && hasOwn(opts, 'phaseTimeoutMs')) {
    const raw = ownFieldSafe(opts, 'phaseTimeoutMs');
    if (!raw.present || typeof raw.value !== 'number' || !Number.isFinite(raw.value) || !Number.isInteger(raw.value) || raw.value <= 0) {
      pushError(errors, 'invalid-option', 'phaseTimeoutMs', `phaseTimeoutMs 必须为正整数毫秒（收到 ${describe(raw.value)}）`);
    } else {
      phaseTimeoutMs = raw.value;
    }
  }

  let generatedAt = null;
  if (errors.length === 0 && hasOwn(opts, 'generatedAt')) {
    const raw = ownFieldSafe(opts, 'generatedAt');
    if (!raw.present || typeof raw.value !== 'string' || raw.value.trim().length === 0 || Number.isNaN(Date.parse(raw.value))) {
      pushError(errors, 'invalid-option', 'generatedAt', `generatedAt 必须为可解析时间字符串（收到 ${describe(raw.value)}）`);
    } else {
      generatedAt = raw.value;
    }
  }

  let approvals = null;
  if (errors.length === 0 && hasOwn(opts, 'approvals')) {
    const raw = ownFieldSafe(opts, 'approvals');
    const snap = raw.present ? strictSnapshot(raw.value) : { ok: false, errors: [] };
    if (!snap.ok || !isPlainObject(snap.value)) {
      pushError(errors, 'invalid-option', 'approvals', 'approvals 必须为严格 JSON 普通对象（{ frameMs?: { approvedBy, decisionRef }, wallToSettled?: {...} }）');
    } else {
      approvals = snap.value;
    }
  }

  if (errors.length === 0 && hasOwn(opts, 'dryRun')) {
    const raw = ownFieldSafe(opts, 'dryRun');
    if (!raw.present || typeof raw.value !== 'boolean') {
      pushError(errors, 'invalid-option', 'dryRun', `dryRun 必须为布尔值（收到 ${describe(raw.value)}）`);
    } else {
      dryRun = raw.value;
    }
  }

  const provided = {};
  for (const name of M2_WINDOW_DRIVER_NAMES) provided[name] = false;
  const driversField = ownFieldSafe(opts, 'drivers');
  if (errors.length === 0 && driversField.present && (driversField.value !== undefined || driversField.unreadable === true)) {
    if (driversField.unreadable === true || !isPlainObject(driversField.value)) {
      pushError(errors, 'invalid-option', 'drivers', 'drivers 必须为普通对象（函数映射）');
    } else {
      const driversObj = driversField.value;
      let driverKeys = [];
      try {
        driverKeys = Object.keys(driversObj);
      } catch {
        pushError(errors, 'invalid-option', 'drivers', 'drivers 键无法枚举（Proxy/getter 抛错）');
      }
      for (const key of driverKeys) {
        if (!M2_WINDOW_DRIVER_NAMES.includes(key)) {
          pushError(errors, 'unexpected-driver', `drivers.${key}`, `未知驱动 ${key}（只接受 ${M2_WINDOW_DRIVER_NAMES.join(', ')}）`);
        }
      }
      for (const name of M2_WINDOW_DRIVER_NAMES) {
        let isFn = false;
        if (hasOwn(driversObj, name)) {
          try {
            isFn = typeof driversObj[name] === 'function';
          } catch {
            isFn = false;
          }
          if (!isFn) pushError(errors, 'invalid-driver', `drivers.${name}`, `驱动 ${name} 必须为函数`);
        }
        provided[name] = isFn;
      }
    }
  }
  const missing = M2_WINDOW_DRIVER_NAMES.filter((name) => provided[name] !== true);

  const phases = M2_WINDOW_PHASES.map((phase) => deepFreeze({
    id: phase.id,
    order: phase.order,
    group: phase.group,
    inWindow: phase.inWindow,
    driver: phase.driver,
    dependsOn: phase.dependsOn.slice(),
    output: phase.output,
    description: phase.description,
    status: 'pending',
    failure: null,
  }));

  const planOk = errors.length === 0;
  const plan = deepFreeze({
    ok: planOk,
    schemaVersion: M2_WINDOW_PLAN_SCHEMA_VERSION,
    kind: M2_WINDOW_PLAN_KIND,
    dryRun: true,
    mode: dryRun ? 'dry-run' : 'execute',
    windowId,
    generatedAt,
    phaseTimeoutMs,
    approvals,
    phases,
    inWindowPhaseIds: M2_WINDOW_IN_WINDOW_PHASE_IDS,
    drivers: {
      required: M2_WINDOW_DRIVER_NAMES,
      provided,
      missing,
      ready: planOk && missing.length === 0,
    },
    ready: planOk && missing.length === 0,
    games: {
      preferred: M2_FORMAL_PREFERRED_GAMES,
      sweep: M2_FORMAL_GAMES,
    },
    lockedThresholds: LOCKED_THRESHOLDS_VIEW,
    guards: {
      browserLaunchedByOrchestrator: false,
      reportsWrite: false,
      hardGateOverridesAccepted: false,
      strictPhaseOrder: true,
    },
    notes: ['dry-run 计划：只描述阶段顺序/依赖/驱动与锁定阈值；不调用任何驱动、不启动浏览器、不写 reports/'],
    errors,
    warnings,
  });
  return plan;
}

// ---------------------------------------------------------------------------
// Phase state machine (strict order, no repeats, fail stops the run)
// ---------------------------------------------------------------------------

function normalizeFailure(failure) {
  if (!isPlainObject(failure)) {
    return deepFreeze({ code: 'phase-failed', message: describe(failure) });
  }
  const snap = strictSnapshot(failure);
  if (!snap.ok || !isPlainObject(snap.value)) {
    return deepFreeze({ code: 'phase-failed', message: describeValidationErrors(snap.errors) || 'phase-failed' });
  }
  const out = snap.value;
  if (typeof out.code !== 'string' || out.code.length === 0) out.code = 'phase-failed';
  if (typeof out.message !== 'string') out.message = describe(out.message);
  return deepFreeze(out);
}

function validatePlanShape(plan) {
  if (!isPlainObject(plan)) throw new TypeError('createM2WindowStateMachine: plan 必须为 buildM2WindowPlan() 生成的普通对象');
  if (plan.schemaVersion !== M2_WINDOW_PLAN_SCHEMA_VERSION || plan.kind !== M2_WINDOW_PLAN_KIND) {
    throw new TypeError(`createM2WindowStateMachine: plan schemaVersion/kind 必须为 ${M2_WINDOW_PLAN_SCHEMA_VERSION} / ${M2_WINDOW_PLAN_KIND}`);
  }
  const list = plan.phases;
  if (!Array.isArray(list) || list.length !== M2_WINDOW_PHASES.length) {
    throw new TypeError(`createM2WindowStateMachine: plan.phases 必须为 ${M2_WINDOW_PHASES.length} 个锁定阶段的数组（禁止伪造/跳过阶段）`);
  }
  for (let i = 0; i < M2_WINDOW_PHASES.length; i += 1) {
    const expected = M2_WINDOW_PHASES[i];
    const got = list[i];
    if (!isPlainObject(got)
      || got.id !== expected.id
      || got.order !== expected.order
      || got.inWindow !== expected.inWindow
      || got.driver !== expected.driver) {
      throw new TypeError(`createM2WindowStateMachine: plan.phases[${i}] 与锁定阶段表不一致（期望 ${expected.id}@${expected.order}，禁止伪造/重排阶段）`);
    }
    const deps = got.dependsOn;
    if (!Array.isArray(deps) || deps.length !== expected.dependsOn.length
      || deps.some((dep, j) => dep !== expected.dependsOn[j])) {
      throw new TypeError(`createM2WindowStateMachine: plan.phases[${i}].dependsOn 与锁定依赖不一致（禁止篡改阶段依赖）`);
    }
  }
}

export function createM2WindowStateMachine(plan) {
  validatePlanShape(plan);
  const rows = M2_WINDOW_PHASES.map((phase) => ({
    id: phase.id,
    order: phase.order,
    group: phase.group,
    inWindow: phase.inWindow,
    driver: phase.driver,
    dependsOn: phase.dependsOn.slice(),
    status: 'pending',
    failure: null,
  }));
  let runStatus = 'idle';
  let currentPhaseId = null;
  let failedPhaseId = null;

  const findRow = (phaseId) => {
    if (typeof phaseId !== 'string' || phaseId.length === 0) return null;
    for (const row of rows) if (row.id === phaseId) return row;
    return null;
  };
  const nextPendingRow = () => rows.find((row) => row.status === 'pending') || null;
  const countStatus = (status) => rows.filter((row) => row.status === status).length;

  const state = () => {
    const next = nextPendingRow();
    return deepFreeze({
      schemaVersion: M2_WINDOW_STATE_SCHEMA_VERSION,
      status: runStatus,
      currentPhaseId,
      failedPhaseId,
      nextPhaseId: next ? next.id : null,
      overallPass: runStatus === 'passed',
      totalCount: rows.length,
      passedCount: countStatus('passed'),
      failedCount: countStatus('failed'),
      blockedCount: countStatus('blocked'),
      pendingCount: countStatus('pending'),
      runningCount: countStatus('running'),
      phases: rows.map((row) => ({
        id: row.id,
        order: row.order,
        group: row.group,
        inWindow: row.inWindow,
        driver: row.driver,
        dependsOn: row.dependsOn.slice(),
        status: row.status,
        failure: row.failure,
      })),
    });
  };

  const checkStart = (phaseId) => {
    const row = findRow(phaseId);
    if (!row) {
      return { ok: false, code: 'unknown-phase', phaseId, message: `未知阶段 ${describe(phaseId)}（只接受 ${M2_WINDOW_PHASE_IDS.join(', ')}）` };
    }
    if (runStatus === 'failed') {
      return { ok: false, code: 'run-failed', phaseId: row.id, failedPhaseId, message: `运行已在阶段 ${failedPhaseId} 失败，禁止继续启动后续阶段冒充通过` };
    }
    if (row.status !== 'pending') {
      return { ok: false, code: 'phase-repeat', phaseId: row.id, status: row.status, message: `阶段 ${row.id} 当前状态为 ${row.status}，不得重复启动/重复执行` };
    }
    const expected = nextPendingRow();
    if (!expected || expected.id !== row.id) {
      return {
        ok: false,
        code: 'phase-order-violation',
        phaseId: row.id,
        expected: expected ? expected.id : null,
        message: `阶段跳序：当前只能启动 ${expected ? expected.id : '（无）'}，收到 ${row.id}`,
      };
    }
    const unmet = row.dependsOn.filter((dep) => {
      const depRow = findRow(dep);
      return !depRow || depRow.status !== 'passed';
    });
    if (unmet.length > 0) {
      return { ok: false, code: 'dependency-unmet', phaseId: row.id, unmet, message: `阶段 ${row.id} 依赖未满足：${unmet.join(', ')}` };
    }
    return { ok: true, row };
  };

  return Object.freeze({
    start(phaseId) {
      const check = checkStart(phaseId);
      if (!check.ok) return deepFreeze(check);
      const { row } = check;
      row.status = 'running';
      runStatus = 'running';
      currentPhaseId = row.id;
      return deepFreeze({ ok: true, phaseId: row.id, order: row.order });
    },
    canStart(phaseId) {
      const check = checkStart(phaseId);
      if (!check.ok) return deepFreeze(check);
      return deepFreeze({ ok: true, phaseId: check.row.id, order: check.row.order });
    },
    pass(phaseId) {
      const row = findRow(phaseId);
      if (!row) return deepFreeze({ ok: false, code: 'unknown-phase', phaseId, message: `未知阶段 ${describe(phaseId)}` });
      if (runStatus === 'failed') {
        return deepFreeze({ ok: false, code: 'run-failed', phaseId: row.id, failedPhaseId, message: `运行已在阶段 ${failedPhaseId} 失败，禁止把后续阶段标记为通过` });
      }
      if (row.status !== 'running') {
        return deepFreeze({ ok: false, code: 'phase-not-running', phaseId: row.id, status: row.status, message: `阶段 ${row.id} 当前状态为 ${row.status}，只能对 running 阶段调用 pass` });
      }
      row.status = 'passed';
      currentPhaseId = null;
      if (rows.every((r) => r.status === 'passed')) runStatus = 'passed';
      return deepFreeze({ ok: true, phaseId: row.id, status: row.status, runStatus });
    },
    fail(phaseId, failure) {
      const row = findRow(phaseId);
      if (!row) return deepFreeze({ ok: false, code: 'unknown-phase', phaseId, message: `未知阶段 ${describe(phaseId)}` });
      if (runStatus === 'failed') {
        return deepFreeze({ ok: false, code: 'run-failed', phaseId: row.id, failedPhaseId, message: `运行已在阶段 ${failedPhaseId} 失败` });
      }
      if (row.status !== 'running') {
        return deepFreeze({ ok: false, code: 'phase-not-running', phaseId: row.id, status: row.status, message: `阶段 ${row.id} 当前状态为 ${row.status}，只能对 running 阶段调用 fail` });
      }
      row.status = 'failed';
      row.failure = normalizeFailure(failure);
      currentPhaseId = null;
      failedPhaseId = row.id;
      runStatus = 'failed';
      for (const r of rows) {
        if (r.status === 'pending') r.status = 'blocked';
      }
      return deepFreeze({ ok: true, phaseId: row.id, failedPhaseId: row.id });
    },
    state,
  });
}

// ---------------------------------------------------------------------------
// outerMeta same-window verification (evaluateCleanWindow + self-report
// conflicts + 27-field shape + sampleCounts binding)
// ---------------------------------------------------------------------------

/**
 * Verify a raw clean-window outerMeta for the single formal window.
 * Pure, fail-closed, never throws; returns a deep-frozen summary.
 * @param {object} outerMeta
 * @param {{ expectedColdSamples?: number }} [options]
 */
export function verifyWindowOuterMeta(outerMeta, options = {}) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const addOnce = (code, message, extra) => {
    const key = `${code}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ source: 'window-orchestrator', code, message, ...(extra || {}) });
  };

  let expectedColdSamples = null;
  const opts = isPlainObject(options) ? options : {};
  if (hasOwn(opts, 'expectedColdSamples')) {
    const raw = ownFieldSafe(opts, 'expectedColdSamples');
    if (!raw.present || typeof raw.value !== 'number' || !Number.isInteger(raw.value) || raw.value < 0) {
      addOnce('invalid-option', `expectedColdSamples 必须为非负整数（收到 ${describe(raw.value)}）`);
    } else {
      expectedColdSamples = raw.value;
    }
  }

  const failSummary = (problems) => deepFreeze({
    ok: false,
    windowValid: false,
    exclusiveWindow: false,
    failedChecks: [],
    checks: {},
    structureOk: false,
    expectedColdSamples,
    problems,
    errors,
    warnings,
  });

  if (!isPlainObject(outerMeta)) {
    addOnce('outer-meta-invalid-type', `outerMeta 必须为普通对象（干净窗原始元数据，收到 ${describe(outerMeta)}）`);
    return failSummary([]);
  }

  let evaluation;
  try {
    evaluation = evaluateCleanWindow({ outerMeta });
  } catch (error) {
    addOnce('outer-meta-verification-error', `evaluateCleanWindow 抛错：${safeErrorMessage(error)}`);
    return failSummary([]);
  }
  if (evaluation === null || typeof evaluation !== 'object') {
    addOnce('outer-meta-verification-error', 'evaluateCleanWindow 返回非预期结果');
    return failSummary([]);
  }
  const failedChecks = Array.isArray(evaluation.failedChecks)
    ? evaluation.failedChecks.filter((item) => typeof item === 'string').slice()
    : [];
  const checks = isPlainObject(evaluation.checks) ? { ...evaluation.checks } : {};
  const recomputedWindowValid = evaluation.windowValid === true;
  const recomputedExclusive = evaluation.exclusiveWindow === true;

  let struct;
  try {
    struct = validateColdDeckOuterMeta(outerMeta, expectedColdSamples !== null ? { expectedColdSamples } : {});
  } catch (error) {
    addOnce('outer-meta-verification-error', `validateColdDeckOuterMeta 抛错：${safeErrorMessage(error)}`);
    return failSummary([]);
  }
  const problems = Array.isArray(struct.problems) ? struct.problems.filter((p) => typeof p === 'string').slice() : [];
  for (const problem of problems) {
    if (problem.startsWith('self-report-')) continue; // explicit checks below mirror assembly conflict codes
    if (problem.startsWith('recomputation-window-invalid')) continue; // explicit windowValid check below
    if (problem.startsWith('recomputation-threw')) {
      addOnce('outer-meta-verification-error', problem);
      continue;
    }
    if (problem.includes('sampleCounts.cold-deck=')) {
      addOnce('outer-meta-sample-count-mismatch', `同窗绑定失败：${problem}`);
      continue;
    }
    addOnce('outer-meta-structure-invalid', problem);
  }

  const wv = ownFieldSafe(outerMeta, 'windowValid');
  if (wv.present) {
    if (typeof wv.value !== 'boolean') {
      addOnce('outer-meta-self-report-invalid', `outerMeta.windowValid 必须为布尔值（收到 ${describe(wv.value)}）`);
    } else if (wv.value !== true) {
      addOnce('outer-meta-window-declaration-conflict', `outerMeta.windowValid=${wv.value}，正式单窗要求干净窗自报为 true`);
    } else if (!recomputedWindowValid) {
      addOnce(
        'outer-meta-self-report-conflict',
        `outerMeta 自报 windowValid=true，但 evaluateCleanWindow 现场复核未通过（failedChecks=${failedChecks.join(', ') || 'unknown'}）`,
        { failedChecks: failedChecks.slice() },
      );
    }
  }
  const ex = ownFieldSafe(outerMeta, 'exclusiveWindow');
  if (ex.present) {
    if (typeof ex.value !== 'boolean') {
      addOnce('outer-meta-self-report-invalid', `outerMeta.exclusiveWindow 必须为布尔值（收到 ${describe(ex.value)}）`);
    } else if (ex.value !== true) {
      addOnce('outer-meta-exclusive-window-declaration-conflict', `outerMeta.exclusiveWindow=${ex.value}，正式单窗要求独占窗自报为 true`);
    } else if (!recomputedExclusive) {
      addOnce('outer-meta-self-report-conflict', 'outerMeta 自报 exclusiveWindow=true，但 evaluateCleanWindow 现场复核独占锁证据未满足');
    }
  }
  const failedList = ownFieldSafe(outerMeta, 'windowValidFailedChecks');
  if (failedList.present) {
    if (!Array.isArray(failedList.value)) {
      addOnce('outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks 必须为数组');
    } else if (failedList.value.length > 0) {
      addOnce('outer-meta-failed-checks-conflict', `outerMeta.windowValidFailedChecks 非空（${failedList.value.length} 项），与干净窗通过结论矛盾`);
    } else if (failedChecks.length > 0) {
      addOnce('outer-meta-self-report-conflict', `outerMeta 自报空失败列表，但 evaluateCleanWindow 检出失败：${failedChecks.join(', ')}`);
    }
  }
  const selfChecks = ownFieldSafe(outerMeta, 'windowValidChecks');
  if (selfChecks.present) {
    if (!isPlainObject(selfChecks.value)) {
      addOnce('outer-meta-failed-checks-conflict', 'outerMeta.windowValidChecks 必须为检查结果对象');
    } else {
      for (const key of Object.keys(selfChecks.value)) {
        if (selfChecks.value[key] === false) {
          addOnce('outer-meta-failed-checks-conflict', `outerMeta.windowValidChecks.${key}=false，与干净窗复核通过结论矛盾`);
        } else if (selfChecks.value[key] === true && failedChecks.includes(key)) {
          addOnce('outer-meta-self-report-conflict', `outerMeta.windowValidChecks.${key}=true，但 evaluateCleanWindow 复核该检查失败`);
        }
      }
    }
  }
  const probesPass = ownFieldSafe(outerMeta, 'probesPass');
  if (probesPass.present && probesPass.value === true && checks.probesPass === false) {
    addOnce('outer-meta-self-report-conflict', 'outerMeta 自报 probesPass=true，但 evaluateCleanWindow 复核探针检查失败');
  }
  const allLoadsOk = ownFieldSafe(outerMeta, 'allLoadsOk');
  if (allLoadsOk.present && allLoadsOk.value === true && checks.allLoadsOk === false) {
    addOnce('outer-meta-self-report-conflict', 'outerMeta 自报 allLoadsOk=true，但 evaluateCleanWindow 复核负载条件失败');
  }
  const fatal = ownFieldSafe(outerMeta, 'fatalError');
  if (fatal.present && fatal.value !== null && fatal.value !== undefined && fatal.value !== false && fatal.value !== '') {
    addOnce('outer-meta-fatal-error', `outerMeta 记录了 fatalError=${describe(fatal.value)}，拒绝采信本次窗口`);
  }

  if (!recomputedWindowValid) {
    addOnce(
      'outer-meta-window-invalid',
      `evaluateCleanWindow 现场复核 windowValid=false（failedChecks=${failedChecks.join(', ') || 'unknown'}）`,
      { failedChecks: failedChecks.slice() },
    );
  }
  if (!recomputedExclusive) {
    addOnce('outer-meta-exclusive-window-invalid', 'evaluateCleanWindow 现场复核独占锁证据未满足（exclusiveWindow=false）');
  }

  const structureOk = struct.structOk === true;
  const ok = errors.length === 0
    && structureOk
    && recomputedWindowValid
    && recomputedExclusive
    && struct.windowValid === true
    && struct.exclusiveWindow === true;
  return deepFreeze({
    ok,
    windowValid: recomputedWindowValid,
    exclusiveWindow: recomputedExclusive,
    failedChecks,
    checks,
    structureOk,
    expectedColdSamples,
    problems,
    errors,
    warnings,
  });
}

// ---------------------------------------------------------------------------
// Per-phase output validators
// ---------------------------------------------------------------------------

function validationFailure(errors) {
  const first = errors[0] || { code: 'invalid-output', message: 'invalid output' };
  return {
    ok: false,
    failure: {
      code: first.code,
      message: describeValidationErrors(errors),
      details: { errors: errors.slice(0, 16) },
    },
  };
}

function validatePrepOutput(raw) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  if (!isPlainObject(raw)) {
    err('pre-lock-prep-invalid-output', '$', 'prepareWindow 必须返回普通对象 { environment, evidenceLayers, disclosure, tierCounts? }');
    return validationFailure(errors);
  }
  for (const key of Object.keys(raw)) {
    if (PREP_FORBIDDEN_KEYS.includes(key)) {
      err('pre-lock-prep-forbidden-field', key, `prepareWindow 禁止提供 ${key}（窗口证据/阈值/裁决/臂数据由对应阶段与锁定模块负责）`);
    } else if (!PREP_ALLOWED_KEYS.includes(key)) {
      err('pre-lock-prep-unexpected-field', key, `prepareWindow 未知输出字段 ${key}（只接受 ${PREP_ALLOWED_KEYS.join(', ')}）`);
    }
  }
  for (const key of ['environment', 'evidenceLayers', 'disclosure']) {
    if (!hasOwn(raw, key)) {
      err('pre-lock-prep-missing-field', key, `prepareWindow 缺少必需字段 ${key}`);
    } else if (!isPlainObject(raw[key])) {
      err('pre-lock-prep-invalid-output', key, `prepareWindow.${key} 必须为普通对象`);
    }
  }
  if (hasOwn(raw, 'tierCounts') && !isPlainObject(raw.tierCounts)) {
    err('pre-lock-prep-invalid-output', 'tierCounts', 'prepareWindow.tierCounts 若提供必须为普通对象');
  }
  if (errors.length > 0) return validationFailure(errors);
  const companions = {
    environment: raw.environment,
    evidenceLayers: raw.evidenceLayers,
    disclosure: raw.disclosure,
  };
  if (hasOwn(raw, 'tierCounts')) companions.tierCounts = raw.tierCounts;
  return { ok: true, companions };
}

function validateColdDeckArmOutput(raw) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  let samples = null;
  let approvals = null;
  if (Array.isArray(raw)) {
    samples = raw;
  } else if (isPlainObject(raw)) {
    for (const key of Object.keys(raw)) {
      if (TIMING_FORBIDDEN_KEYS.includes(key)) {
        err('timing-abba-forbidden-input', key, `runColdDeckArm 不得提供 ${key}（阈值/窗口参数由编排器锁定并绑定，臂只交原始 samples）`);
      } else if (key !== 'samples' && key !== 'approvals') {
        err('timing-abba-unexpected-field', key, `runColdDeckArm 未知输出字段 ${key}（只接受 samples/approvals）`);
      }
    }
    if (!hasOwn(raw, 'samples')) {
      err('timing-abba-invalid-output', 'samples', 'runColdDeckArm 缺少 samples 数组');
    } else if (!Array.isArray(raw.samples)) {
      err('timing-abba-invalid-output', 'samples', 'runColdDeckArm.samples 必须为数组');
    } else {
      samples = raw.samples;
    }
    if (hasOwn(raw, 'approvals')) {
      if (!isPlainObject(raw.approvals)) {
        err('timing-abba-invalid-output', 'approvals', 'runColdDeckArm.approvals 必须为普通对象');
      } else {
        approvals = raw.approvals;
      }
    }
  } else {
    err('timing-abba-invalid-output', '$', 'runColdDeckArm 必须返回 samples 数组或 { samples, approvals? } 对象');
  }
  if (samples !== null) {
    if (samples.length === 0) {
      err('timing-abba-empty-samples', 'samples', 'runColdDeckArm 返回空 samples（没有测量数据不得继续）');
    } else if (samples.length < COLD_DECK_MIN_PER_ARM * 2) {
      err('timing-abba-insufficient-samples', 'samples', `runColdDeckArm samples 数 ${samples.length} < 最小 ${COLD_DECK_MIN_PER_ARM * 2}（audit/native 各须 ≥${COLD_DECK_MIN_PER_ARM}，§4.4 不得少样本）`);
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, samples, approvals };
}

function validateP0DualOutput(raw) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  if (!isPlainObject(raw)) {
    err('p0-dual-run-invalid-output', '$', 'runOptinDual 必须返回 M343 m2-optin-local-dual-run/1 运行报告');
    return validationFailure(errors);
  }
  if (raw.schemaVersion !== 'm2-optin-local-dual-run/1') {
    err('p0-dual-run-schema-unsupported', 'schemaVersion', `M343 运行报告 schemaVersion 必须为 "m2-optin-local-dual-run/1"（收到 ${describe(raw.schemaVersion)}）`);
  }
  if (raw.status !== 'completed') {
    err('p0-dual-run-not-completed', 'status', `M343 运行报告 status=${describe(raw.status)}（要求 completed；pending-integration/slot-unavailable 等一律拒绝）`);
  }
  if (raw.ok !== true) {
    err('p0-dual-run-not-ok', 'ok', `M343 运行报告 ok=${describe(raw.ok)}（红项/未闭合，拒绝继续）`);
  }
  if (!hasOwn(raw, 'p0')) {
    err('p0-dual-run-missing-p0', 'p0', 'M343 运行报告缺少 p0（m2-dom-p0-optin/1 臂报告）');
  } else if (!isPlainObject(raw.p0)) {
    err('p0-dual-run-invalid-output', 'p0', 'M343 运行报告 p0 必须为对象');
  } else if (raw.p0.schemaVersion !== 'm2-dom-p0-optin/1') {
    err('p0-dual-run-schema-unsupported', 'p0.schemaVersion', `p0 臂报告 schemaVersion 必须为 "m2-dom-p0-optin/1"（收到 ${describe(raw.p0.schemaVersion)}）`);
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, p0Report: raw.p0 };
}

function derivePageErrorSection(raw) {
  let result;
  try {
    result = buildM2PageErrorSection(raw);
  } catch (error) {
    return { ok: false, failure: { code: 'pageerror-sweep-builder-threw', message: `M349 buildM2PageErrorSection 抛错：${safeErrorMessage(error)}` } };
  }
  if (!isPlainObject(result) || result.ok !== true) {
    const errors = isPlainObject(result) && Array.isArray(result.errors) ? result.errors.slice(0, 12) : [];
    const firstCode = errors[0] && typeof errors[0].code === 'string' ? errors[0].code : 'pageerror-sweep-invalid';
    return {
      ok: false,
      failure: {
        code: firstCode === 'missing-game' ? 'pageerror-sweep-incomplete' : 'pageerror-sweep-invalid',
        message: `9 款 pageerror 巡检原始输入被 M349 builder 拒绝：${errors.map((e) => `${e.code}@${e.path}`).join(', ').slice(0, 800)}`,
        details: { errors },
      },
    };
  }
  const section = result.section;
  if (!isPlainObject(section)) {
    return { ok: false, failure: { code: 'pageerror-sweep-invalid', message: 'M349 builder 未返回 section 对象' } };
  }
  const missingGames = Array.isArray(section.missingGames) ? section.missingGames.slice() : [];
  if (missingGames.length > 0) {
    return {
      ok: false,
      failure: {
        code: 'pageerror-sweep-incomplete',
        message: `9 款 pageerror 巡检未闭合（missing = unknown，不判绿）：${missingGames.join(', ')}`,
        details: { missingGames, missingReasons: section.missingReasons },
      },
    };
  }
  if (section.allZero !== true) {
    return {
      ok: false,
      failure: {
        code: 'pageerror-sweep-not-green',
        message: '9 款 pageerror 巡检计数非零（pageerror / non-favicon 404 / unhandled rejection / 白屏 / crash 必须全 0）',
        details: {
          pageErrorsTotal: section.pageErrorsTotal,
          nonFavicon404Total: section.nonFavicon404Total,
          unhandledRejectionsTotal: section.unhandledRejectionsTotal,
          whiteScreenCount: section.whiteScreenCount,
          crashCount: section.crashCount,
        },
      },
    };
  }
  return { ok: true, result };
}

function validateCircuitOutput(raw) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  if (!isPlainObject(raw)) {
    err('circuit-drill-invalid-output', '$', 'runCircuitDrill 必须返回 circuit-drill/1 段或 M339 扁平 circuitDrill 节对象');
    return validationFailure(errors);
  }
  if (hasOwn(raw, 'schemaVersion')) {
    if (raw.schemaVersion !== 'circuit-drill/1') {
      err('circuit-drill-schema-unsupported', 'schemaVersion', `circuitDrill schemaVersion 必须为 "circuit-drill/1"（收到 ${describe(raw.schemaVersion)}）`);
    } else {
      let flat = null;
      try {
        flat = toM2FormalCircuitSection(raw);
      } catch (error) {
        err('circuit-drill-invalid', 'schemaVersion', `toM2FormalCircuitSection 抛错：${safeErrorMessage(error)}`);
      }
      if (flat === null) {
        err('circuit-drill-not-green', '$', 'circuit-drill/1 段未通过 M339 适配校验（node/window/探针/浏览器臂必须全绿；red/skipped/degraded/篡改一律拒绝）');
      } else if (!isPlainObject(raw.summary) || raw.summary.overallOk !== true) {
        err('circuit-drill-not-green', 'summary.overallOk', 'circuit-drill/1 summary.overallOk 必须为 true（请求的浏览器臂未 driven 全绿或 summary 缺失均拒绝）');
      }
    }
  } else {
    for (const key of FLAT_CIRCUIT_REQUIRED_KEYS) {
      if (!hasOwn(raw, key)) err('circuit-drill-invalid', key, `扁平 circuitDrill 节缺少必需字段 ${key}`);
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, section: raw };
}

// ---------------------------------------------------------------------------
// Driver invocation / timeout
// ---------------------------------------------------------------------------

function invokeDriverWithTimeout(fn, ctx, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => done({ kind: 'timeout' }), timeoutMs);
    let returned;
    try {
      returned = fn(ctx);
    } catch (error) {
      done({ kind: 'threw', error });
      return;
    }
    Promise.resolve(returned).then(
      (value) => done({ kind: 'ok', value }),
      (error) => done({ kind: 'threw', error }),
    );
  });
}

async function invokeDriverPhase(desc, driverFns, ctxBase, timeoutMs) {
  const driverName = desc.driver;
  const fn = driverFns[driverName];
  if (typeof fn !== 'function') {
    return { ok: false, failure: { code: 'missing-driver', driver: driverName, message: `阶段 ${desc.id} 缺少驱动 ${driverName}` } };
  }
  const ctx = deepFreeze({ ...ctxBase, phaseId: desc.id, inWindow: desc.inWindow, timeoutMs });
  const outcome = await invokeDriverWithTimeout(fn, ctx, timeoutMs);
  if (outcome.kind === 'timeout') {
    return {
      ok: false,
      failure: {
        code: 'phase-timeout',
        driver: driverName,
        timeoutMs,
        message: `阶段 ${desc.id} 超过单阶段时间预算 ${timeoutMs}ms（超时/超窗 fail-closed）`,
      },
    };
  }
  if (outcome.kind === 'threw') {
    return {
      ok: false,
      failure: { code: 'driver-threw', driver: driverName, message: `驱动 ${driverName} 抛错：${safeErrorMessage(outcome.error)}` },
    };
  }
  const snapshot = strictSnapshot(outcome.value);
  if (!snapshot.ok) {
    return {
      ok: false,
      failure: {
        code: 'invalid-output',
        driver: driverName,
        message: `驱动 ${driverName} 返回值不是严格 JSON 值（拒绝 getter/非有限数/undefined/循环/非普通对象）`,
        details: { errors: snapshot.errors.slice(0, 12) },
      },
    };
  }
  return { ok: true, value: snapshot.value };
}

// ---------------------------------------------------------------------------
// Evaluator verdict cross-check
// ---------------------------------------------------------------------------

function verdictFingerprint(verdict) {
  if (!isPlainObject(verdict)) return 'invalid';
  const safe = {
    formalPass: verdict.formalPass === true,
    accepted: verdict.accepted === true,
    summary: isPlainObject(verdict.summary) ? verdict.summary : null,
    gates: Array.isArray(verdict.gates)
      ? verdict.gates.map((g) => ({
        gateId: g && g.gateId,
        status: g && g.status,
        reason: g && g.reason !== undefined ? g.reason : null,
      }))
      : null,
    rejectedReasons: Array.isArray(verdict.rejectedReasons)
      ? verdict.rejectedReasons.map((r) => (r && r.code !== undefined ? r.code : null))
      : null,
    window: isPlainObject(verdict.window)
      ? {
        windowValid: verdict.window.windowValid,
        exclusiveWindow: verdict.window.exclusiveWindow,
        source: verdict.window.source,
        conflict: verdict.window.conflict,
        outerMetaPresent: verdict.window.outerMetaPresent,
        failedChecks: verdict.window.failedChecks,
      }
      : null,
    interval: isPlainObject(verdict.interval)
      ? {
        frameMs: verdict.interval.frameMs,
        wallToSettled: verdict.interval.wallToSettled,
        upperEdgeUsed: verdict.interval.upperEdgeUsed,
        noGo: verdict.interval.noGo,
      }
      : null,
  };
  try {
    return JSON.stringify(safe);
  } catch {
    return 'unserializable';
  }
}

// ---------------------------------------------------------------------------
// Result builders
// ---------------------------------------------------------------------------

function emptyArtifacts() {
  return {
    prep: null,
    coldDeckReport: null,
    p0Report: null,
    pageErrors: null,
    circuitDrill: null,
  };
}

function frozenArtifactsCopy(artifacts) {
  return {
    prep: artifacts.prep,
    coldDeckReport: artifacts.coldDeckReport,
    p0Report: artifacts.p0Report,
    pageErrors: artifacts.pageErrors,
    circuitDrill: artifacts.circuitDrill,
  };
}

function buildDryRunResult(plan) {
  const phases = plan.phases.map((phase) => ({
    id: phase.id,
    order: phase.order,
    group: phase.group,
    inWindow: phase.inWindow,
    driver: phase.driver,
    dependsOn: phase.dependsOn.slice(),
    status: phase.status,
    failure: phase.failure,
  }));
  return deepFreeze({
    ok: plan.ok,
    schemaVersion: M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M2_WINDOW_ORCHESTRATOR_KIND,
    dryRun: true,
    executed: false,
    ready: plan.ready,
    windowId: plan.windowId,
    generatedAt: plan.generatedAt,
    plan,
    state: null,
    phases,
    outerMetaVerification: null,
    artifacts: emptyArtifacts(),
    bundle: null,
    report: null,
    verdict: null,
    verdictCrossCheck: null,
    formalPass: false,
    overallPass: false,
    errors: plan.errors,
    warnings: plan.warnings,
    notes: ['dry-run：仅生成计划；未调用任何驱动、未启动浏览器、未写 reports/；formalPass/overallPass 恒为 false'],
  });
}

function buildPreflightFailure(plan, errors) {
  const phases = M2_WINDOW_PHASES.map((phase) => ({
    id: phase.id,
    order: phase.order,
    group: phase.group,
    inWindow: phase.inWindow,
    driver: phase.driver,
    dependsOn: phase.dependsOn.slice(),
    status: 'blocked',
    failure: null,
  }));
  return deepFreeze({
    ok: false,
    schemaVersion: M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M2_WINDOW_ORCHESTRATOR_KIND,
    dryRun: false,
    executed: false,
    windowId: plan.windowId,
    generatedAt: plan.generatedAt,
    plan,
    state: null,
    phases,
    outerMetaVerification: null,
    artifacts: emptyArtifacts(),
    bundle: null,
    report: null,
    verdict: null,
    verdictCrossCheck: null,
    formalPass: false,
    overallPass: false,
    errors,
    warnings: plan.warnings,
  });
}

// ---------------------------------------------------------------------------
// Main entry: dry-run by default, executed run with injected drivers
// ---------------------------------------------------------------------------

export async function runM2FormalWindow(options = {}) {
  const plan = buildM2WindowPlan(options);

  if (plan.mode !== 'execute') {
    return buildDryRunResult(plan);
  }

  // Preflight: plan/option errors and missing drivers fail before ANY driver is invoked.
  if (plan.errors.length > 0) {
    const errors = plan.errors.map((e) => ({
      phase: 'preflight',
      code: e.code,
      path: e.path,
      message: e.message,
    }));
    return buildPreflightFailure(plan, errors);
  }
  const driversField = ownFieldSafe(options, 'drivers');
  const driversRaw = isPlainObject(options) && driversField.present && !driversField.unreadable && isPlainObject(driversField.value)
    ? driversField.value
    : null;
  const driverFns = {};
  const missingErrors = [];
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    let fn = null;
    if (driversRaw !== null) {
      try {
        const value = driversRaw[name];
        if (typeof value === 'function') fn = value;
      } catch {
        fn = null;
      }
    }
    if (fn === null) {
      missingErrors.push({
        phase: M2_WINDOW_DRIVER_PHASE_MAP[name],
        code: 'missing-driver',
        driver: name,
        message: `缺少必需驱动 ${name}（阶段 ${M2_WINDOW_DRIVER_PHASE_MAP[name]} 无法执行；只生成计划请使用 dry-run）`,
      });
    }
    driverFns[name] = fn;
  }
  if (missingErrors.length > 0) {
    return buildPreflightFailure(plan, missingErrors);
  }

  const runGeneratedAt = plan.generatedAt !== null ? plan.generatedAt : new Date().toISOString();
  const sm = createM2WindowStateMachine(plan);
  const artifacts = emptyArtifacts();
  const phaseErrors = [];
  const warnings = plan.warnings.slice();
  const ctxBase = {
    windowId: plan.windowId,
    games: { preferred: M2_FORMAL_PREFERRED_GAMES.slice(), sweep: M2_FORMAL_GAMES.slice() },
  };

  let outerMeta = null;
  let outerMetaVerification = null;
  let timingSamples = null;
  let timingApprovals = null;
  let coldDeckReport = null;
  let p0Report = null;
  let pageErrorsResult = null;
  let circuitSection = null;
  let bundle = null;
  let report = null;
  let producerVerdict = null;
  let verdict = null;
  let verdictCrossCheck = null;

  const recordFailure = (phaseId, failure) => {
    const normalized = normalizeFailure(failure);
    phaseErrors.push({
      phase: phaseId,
      ...normalized,
    });
    const res = sm.fail(phaseId, normalized);
    if (!res.ok) {
      phaseErrors.push({ phase: phaseId, code: 'state-machine-rejected', message: res.message });
    }
  };

  for (const desc of M2_WINDOW_PHASES) {
    const started = sm.start(desc.id);
    if (!started.ok) {
      phaseErrors.push({ phase: desc.id, code: 'state-machine-rejected', message: started.message });
      break;
    }

    let phaseOk = false;
    let failure = null;

    if (desc.driver !== null) {
      const invoked = await invokeDriverPhase(desc, driverFns, ctxBase, plan.phaseTimeoutMs);
      if (!invoked.ok) {
        failure = invoked.failure;
      } else if (desc.id === 'pre-lock-prep') {
        const checked = validatePrepOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.prep = checked.companions;
          phaseOk = true;
        }
      } else if (desc.id === 'timing-abba') {
        const checked = validateColdDeckArmOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else if (checked.approvals !== null && plan.approvals !== null) {
          failure = {
            code: 'cold-deck-approvals-conflict',
            message: 'approvals 同时由 options 与 runColdDeckArm 提供（拒绝矛盾来源；upper-edge 准入只允许一个声明来源）',
          };
        } else {
          timingSamples = checked.samples;
          timingApprovals = checked.approvals !== null ? checked.approvals : plan.approvals;
          phaseOk = true;
        }
      } else if (desc.id === 'p0-dual-run') {
        const checked = validateP0DualOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          p0Report = checked.p0Report;
          artifacts.p0Report = p0Report;
          phaseOk = true;
        }
      } else if (desc.id === 'pageerror-sweep') {
        const derived = derivePageErrorSection(invoked.value);
        if (!derived.ok) failure = derived.failure;
        else {
          pageErrorsResult = derived.result;
          artifacts.pageErrors = derived.result;
          phaseOk = true;
        }
      } else if (desc.id === 'circuit-drill') {
        const checked = validateCircuitOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          circuitSection = checked.section;
          artifacts.circuitDrill = circuitSection;
          phaseOk = true;
        }
      } else if (desc.id === 'outer-meta') {
        const verification = verifyWindowOuterMeta(invoked.value, { expectedColdSamples: timingSamples.length });
        outerMetaVerification = verification;
        if (!verification.ok) {
          const primary = verification.errors[0] || { code: 'outer-meta-rejected', message: 'outerMeta 未通过干净窗复核' };
          failure = {
            code: primary.code,
            message: verification.errors.map((e) => e.message).join('; ').slice(0, 1200),
            details: { errors: verification.errors },
          };
        } else {
          outerMeta = invoked.value;
          phaseOk = true;
        }
      }
    } else if (desc.id === 'cold-deck-binding') {
      let built = null;
      try {
        built = buildColdDeckTimingReport({
          samples: timingSamples,
          outerMeta,
          ...(timingApprovals !== null ? { approvals: timingApprovals } : {}),
          generatedAt: runGeneratedAt,
        });
      } catch (error) {
        failure = { code: 'cold-deck-report-threw', message: `buildColdDeckTimingReport 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(built) || built.ok !== true || built.accepted !== true) {
          const problems = isPlainObject(built) && Array.isArray(built.problems) ? built.problems.slice() : [];
          failure = {
            code: 'cold-deck-report-not-accepted',
            message: `冷卡组计时报告未通过（不剔除样本、不放宽阈值）：${problems.join('; ').slice(0, 1000)}`,
            details: {
              ok: isPlainObject(built) ? built.ok === true : false,
              accepted: isPlainObject(built) ? built.accepted === true : false,
              problems,
            },
          };
        } else {
          coldDeckReport = built;
          artifacts.coldDeckReport = built;
          phaseOk = true;
        }
      }
    } else if (desc.id === 'bundle-assembly') {
      const assemblyInput = {
        outerMeta,
        generatedAt: runGeneratedAt,
        coldDeck: coldDeckReport,
        p0: p0Report,
        pageErrors: pageErrorsResult,
        circuitDrill: circuitSection,
        environment: artifacts.prep.environment,
        evidenceLayers: artifacts.prep.evidenceLayers,
        disclosure: artifacts.prep.disclosure,
      };
      if (hasOwn(artifacts.prep, 'tierCounts')) assemblyInput.tierCounts = artifacts.prep.tierCounts;
      let assembled = null;
      try {
        assembled = assembleM2FormalMeasurementBundle(assemblyInput);
      } catch (error) {
        failure = { code: 'bundle-assembly-threw', message: `assembleM2FormalMeasurementBundle 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(assembled) || assembled.ok !== true || !isPlainObject(assembled.bundle)) {
          const errors = isPlainObject(assembled) && Array.isArray(assembled.errors) ? assembled.errors.slice(0, 24) : [];
          failure = {
            code: 'bundle-assembly-rejected',
            message: `M354 装配拒绝：${errors.map((e) => `${e.code}@${e.path}`).join(', ').slice(0, 1000)}`,
            details: { errors },
          };
        } else {
          bundle = assembled.bundle;
          if (Array.isArray(assembled.warnings)) warnings.push(...assembled.warnings);
          phaseOk = true;
        }
      }
    } else if (desc.id === 'producer') {
      let produced = null;
      try {
        produced = produceM2FormalGateReport({ outerMeta, bundle, generatedAt: runGeneratedAt });
      } catch (error) {
        failure = { code: 'producer-threw', message: `produceM2FormalGateReport 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(produced) || produced.ok !== true || !isPlainObject(produced.report) || !isPlainObject(produced.verdict)) {
          const errors = isPlainObject(produced) && Array.isArray(produced.errors) ? produced.errors.slice(0, 24) : [];
          failure = {
            code: 'producer-rejected',
            message: `M346 producer 拒绝：${errors.map((e) => `${e.code}@${e.path}`).join(', ').slice(0, 1000)}`,
            details: { errors },
          };
        } else {
          report = produced.report;
          producerVerdict = produced.verdict;
          if (Array.isArray(produced.warnings)) warnings.push(...produced.warnings);
          phaseOk = true;
        }
      }
    } else if (desc.id === 'evaluator') {
      let direct = null;
      try {
        direct = evaluateM2FormalGateReport(report);
      } catch (error) {
        failure = { code: 'evaluator-threw', message: `evaluateM2FormalGateReport 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(direct)) {
          failure = { code: 'evaluator-invalid-verdict', message: 'evaluateM2FormalGateReport 未返回 verdict 对象' };
        } else if (verdictFingerprint(direct) !== verdictFingerprint(producerVerdict)) {
          failure = { code: 'evaluator-verdict-mismatch', message: '独立 evaluator 现场裁决与 producer 内嵌 verdict 不一致（拒绝矛盾裁决）' };
        } else {
          verdict = direct;
          verdictCrossCheck = {
            performed: true,
            match: true,
            producerFormalPass: producerVerdict.formalPass === true,
            evaluatorFormalPass: direct.formalPass === true,
          };
          if (Array.isArray(direct.warnings)) warnings.push(...direct.warnings);
          phaseOk = true;
        }
      }
    }

    if (!phaseOk) {
      recordFailure(desc.id, failure || { code: 'phase-failed', message: `阶段 ${desc.id} 未产出有效结果` });
      break;
    }
    const passed = sm.pass(desc.id);
    if (!passed.ok) {
      phaseErrors.push({ phase: desc.id, code: 'state-machine-rejected', message: passed.message });
      break;
    }
  }

  const state = sm.state();
  const allPassed = state.status === 'passed' && state.overallPass === true && verdict !== null && report !== null && bundle !== null;

  if (!allPassed) {
    if (phaseErrors.length === 0) {
      phaseErrors.push({ phase: 'orchestrator', code: 'state-not-passed', message: `状态机未达 passed（status=${state.status}），fail-closed` });
    }
    return deepFreeze({
      ok: false,
      schemaVersion: M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
      kind: M2_WINDOW_ORCHESTRATOR_KIND,
      dryRun: false,
      executed: true,
      windowId: plan.windowId,
      generatedAt: runGeneratedAt,
      plan,
      state,
      phases: state.phases,
      outerMetaVerification: outerMetaVerification !== null ? outerMetaVerification : null,
      artifacts: frozenArtifactsCopy(artifacts),
      bundle: null,
      report: null,
      verdict: null,
      verdictCrossCheck: null,
      formalPass: false,
      overallPass: false,
      errors: phaseErrors,
      warnings,
    });
  }

  const formalPass = verdict.formalPass === true;
  return deepFreeze({
    ok: true,
    schemaVersion: M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M2_WINDOW_ORCHESTRATOR_KIND,
    dryRun: false,
    executed: true,
    windowId: plan.windowId,
    generatedAt: runGeneratedAt,
    plan,
    state,
    phases: state.phases,
    outerMetaVerification,
    artifacts: frozenArtifactsCopy(artifacts),
    bundle,
    report,
    verdict,
    verdictCrossCheck,
    formalPass,
    overallPass: formalPass,
    errors: [],
    warnings,
  });
}

export const M2_WINDOW_ORCHESTRATOR = Object.freeze({
  schemaVersion: M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  kind: M2_WINDOW_ORCHESTRATOR_KIND,
  planSchemaVersion: M2_WINDOW_PLAN_SCHEMA_VERSION,
  planKind: M2_WINDOW_PLAN_KIND,
  stateSchemaVersion: M2_WINDOW_STATE_SCHEMA_VERSION,
  phases: M2_WINDOW_PHASES,
  phaseIds: M2_WINDOW_PHASE_IDS,
  inWindowPhaseIds: M2_WINDOW_IN_WINDOW_PHASE_IDS,
  driverNames: M2_WINDOW_DRIVER_NAMES,
  driverPhaseMap: M2_WINDOW_DRIVER_PHASE_MAP,
  defaultPhaseTimeoutMs: M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  defaultWindowId: M2_WINDOW_DEFAULT_WINDOW_ID,
  lockedThresholds: LOCKED_THRESHOLDS_VIEW,
});
