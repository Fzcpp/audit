#!/usr/bin/env node
// M387: M2 formal window end-to-end runner (audit-m2-formal-window-run/1).
//
// Why this module exists (M378 lock protocol driver + M360 orchestrator +
// M354/M346/M339 formal chain, ADR-024 ruling 4 / docs/06 §4):
//   M378 (tools/harness/formal-window-lock-driver.mjs) owns the outer clean
//   window protocol (probes -> drain -> atomic chrome.lock -> runInWindow ->
//   post probes -> ownership rename release -> 27-field outerMeta). M360
//   (tools/m2/formal-window-orchestrator.mjs) owns the 10-phase formal gate
//   chain with injectable drivers, but its readOuterMeta phase requires the
//   FINAL outerMeta that only exists after the lock has been released. This
//   module wires both into a single runnable entry/CLI with no duplicated
//   lock code, no duplicated gate logic and no fabricated evidence:
//
//     1. pre-lock prep (outside the lock): the injected prepareWindow driver
//        runs ONCE before drain/lock, its strict JSON output is validated
//        (same rules as M360 phase 0) and cached;
//     2. M378 runs drain -> atomic wx lock -> post-lock recheck -> preWindow
//        probe -> runInWindow(ctx); inside runInWindow the REAL M360
//        runM2FormalWindow executes phases 0..4 (pre-lock-prep from the cached
//        outside-lock result, then timing-abba / p0-dual-run / pageerror-sweep
//        / circuit-drill with frozen driver ctx extended by ctx.signal);
//        when M360 enters phase 5 (outer-meta) the runner snapshots the
//        in-window outcome (exit code, pageErrorsTotal from the M349 builder,
//        functionalPass, measured cold-deck sample count, optional injected
//        context telemetry) and hands control back to M378 while M360 waits;
//     3. M378 completes postWindow probe / load / postChrome wait / ownership
//        rename release / finalizes the 27-field outerMeta;
//     4. the runner resolves M360's readOuterMeta with THAT exact outerMeta;
//        M360 then runs verifyWindowOuterMeta (live evaluateCleanWindow +
//        self-report conflict + 27-field shape + same-window sampleCounts
//        binding via expectedColdSamples = measured cold-deck samples),
//        cold-deck-binding (M344), bundle-assembly (M354), producer (M346)
//        and evaluator (M339) with its own verdict cross-check;
//     5. the runner cross-checks M360's outerMetaVerification against a
//        direct verifyWindowOuterMeta(outerMeta, { expectedColdSamples }) call
//        and against lockOutcome.windowValid, then returns a deep-frozen
//        summary: windowValid / outerMeta / outerMetaVerification / bundle /
//        report / verdict or a structured refusal.
//
// Entry points:
//   buildM2FormalWindowRunPlan(options)      deterministic dry-run plan: M360
//                                             10 phases + chrome.lock protocol
//                                             precheck plan; never calls a
//                                             driver/probe/clock or touches fs
//   runM2FormalWindowEndToEnd(options)       defaults to dry-run (plan only);
//                                             dryRun:false executes the window
//   parseArgs(argv) / runCli(argv, io)       CLI wrapper (default dry-run)
//
// Exit codes (same convention as M370 produce-formal-gate-report / assemble-
// formal-bundle CLI):
//   0 = dry-run plan ok, or executed end-to-end and the live M339 verdict
//       formalPass === true (windowValid true, outerMeta verified, lock released)
//   1 = executed and a report/verdict was produced but evaluator REJECTs it
//       (M360 ok=true, formalPass=false)
//   2 = usage/options/preflight error, lock protocol refusal (drain/slots/chrome
//       not clean, lock exists, foreign lock untouched), in-window phase
//       failure/timeout/abort, outerMeta rejected by verifyWindowOuterMeta,
//       bundle/producer/evaluator failure, refused reports/ write: structured
//       refusal, no report emitted, CLI writes nothing on exit 2.
//
// What this module is / is not
// ----------------------------
//   - Pure Node, no browser/Playwright launch, no reports/ writes. All I/O,
//     clocks, timers, probes and drivers are injectable. The library entry
//     performs zero direct fs writes; the only fs writes in this file are the
//     CLI's guarded output files. Lock creation/release is exclusively M378's
//     job (atomic 'wx' + ownership rename, never unlink); this module never
//     calls unlink/rm on lock or slot paths.
//   - Never defaults to a real `.team/` directory: explicit `teamDir` or
//     `lockPath` + `slotsDir` is required for execution (dry-run plan reports
//     the resolved target but creates nothing).
//   - Hard-gate thresholds stay locked: `thresholds`, `thresholdsOverride`,
//     `thresholdsOverrideInput`, `windowPolicy`, `policy`, `maxLoadPct`,
//     `minSampleCounts` options are rejected; M2 20/25 & 40/50 and the
//     clean-window probe/drift/load gates are inherited unchanged from M360/
//     M378/clean-window (caller knobs can only be clamped by M378).
//   - No fabricated evidence: missing pageErrors/contexts/sample counts/exit
//     code stay null/absent and fail closed. `sampleCounts['cold-deck']` is
//     always the measured cold-deck sample count from the M360 timing driver;
//     the other three blocks (`cold-battle` / `steady-deck` / `steady-battle`)
//     are NOT measured by the M2 formal arms, so they only come from an
//     explicit `sampleCounts` sidecar (caller-owned measurement input); missing
//     blocks are recorded as 0 with provenance + `sampleCountsMissingBlocks`
//     so `sampleCountsMeetMinimum` fails honestly instead of inventing counts.
//     Context tracking fields (`contextsOpenAtEnd` / `openContextsAfterClose` /
//     `contextLeakMax` / `contextTrackingValid` / optional `loadSamples`) come
//     only from an optional injected `windowTelemetry` provider; absent
//     telemetry leaves them null so `windowValid` is false.
//   - The supplied `readOuterMeta` driver is required to be a function (M360
//     six-driver contract) but is NEVER invoked: the M378 lock protocol outerMeta
//     is the single source for M360 phase 5.
//   - In-window drivers receive a frozen M360 driver ctx extended with
//     `signal` (AbortSignal) wired to both the M378 in-window timeout/abort
//     signal and the runner's optional external `signal`. On abort/timeout the
//     wrappers fail the active phase promptly (which lets M378 release the
//     lock in its finally path); drivers should still observe ctx.signal to
//     stop their own browser work.
//   - Known constraints (documented, fail-closed): M360's own phase timeout
//     (default 300000ms, real timer) also bounds the wait for M378's outerMeta
//     after the lock releases; if the lock tail takes longer than
//     `phaseTimeoutMs`, phase 5 times out and the run fails closed with no
//     report. Raise `phaseTimeoutMs` explicitly for slow hosts.
//
// Dependency injection contract (camelCase only; unknown/forbidden keys reject):
//   lock protocol (forwarded to M378): teamDir | lockPath + slotsDir, fs,
//     probeChrome, listSlots, runProbes, runOuterProbe, runHostLoad, now, sleep,
//     setTimeout, clearTimeout, token, pid, owner, task, quiet, rootPid,
//     probeBaseline | baselineProbe | baselineThroughput, probeAggregate,
//     loadSamples, onDrainSample, drainPollMs, drainMaxMs,
//     drainConsecutiveClean, drainMinCleanIntervalMs, drainMaxRounds,
//     preLockProbeMaxDeviation, windowProbeMaxDeviation, prePostDriftThreshold,
//     loadMaxPct, healthPollMs, postChromeWaitMs, postChromePollMs,
//     inWindowTimeoutMs | runInWindowTimeoutMs
//   orchestrator (forwarded to M360): drivers (six required functions),
//     windowId, phaseTimeoutMs, generatedAt, approvals, dryRun
//   runner-specific: sampleCounts, windowTelemetry, signal
//
// CLI driver module (--run only): `--driver-module <path>` ESM module exporting
//   `createFormalWindowRunDeps(cliContext)` (named) or a default function; the
//   factory may be sync or async and returns the injectable options object
//   above (at least `drivers` + `probeChrome`; `probeBaseline`/lock target
//   may come from CLI flags or the factory; conflicting values reject).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  runFormalWindowLockDriver,
} from '../harness/formal-window-lock-driver.mjs';
import {
  M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M2_WINDOW_DEFAULT_WINDOW_ID,
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_IN_WINDOW_PHASE_IDS,
  M2_WINDOW_PHASE_IDS,
  buildM2WindowPlan,
  runM2FormalWindow,
  verifyWindowOuterMeta,
} from './formal-window-orchestrator.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_THRESHOLDS,
} from './formal-gate-schema.mjs';
import { buildM2PageErrorSection } from './pageerror-formal.mjs';
import { checkWritableTarget } from './produce-formal-gate-report.mjs';
import { renderM2FormalVerdictMarkdown } from './formal-gate-evaluator.mjs';

export const M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION = 'audit-m2-formal-window-run/1';
export const M2_FORMAL_WINDOW_RUN_KIND = 'audit-m2-formal-window-run';
export const M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION = 'audit-m2-formal-window-run-plan/1';
export const M2_FORMAL_WINDOW_RUN_PLAN_KIND = 'audit-m2-formal-window-run-plan';
export const M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION = 'audit-m2-chrome-lock-protocol-plan/1';
export const M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND = 'audit-m2-chrome-lock-protocol-plan';
export const M2_FORMAL_WINDOW_RUN_EXIT_CODES = Object.freeze({
  FORMAL_PASS: 0,
  EVALUATOR_REJECT: 1,
  ERROR: 2,
});
export const M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS = Object.freeze([
  'cold-deck',
  'cold-battle',
  'steady-deck',
  'steady-battle',
]);
export const M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS = Object.freeze([
  'contextsOpenAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
  'contextTrackingValid',
  'loadSamples',
]);
export const M2_FORMAL_WINDOW_RUN_ALLOWED_TELEMETRY_KEYS = M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS;
export const M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT = 'createFormalWindowRunDeps';
export const M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER = 'audit';
export const M2_FORMAL_WINDOW_RUN_DEFAULT_TASK = 'm2-formal-window';

const ORCHESTRATOR_OWNED_KEYS = Object.freeze([
  'drivers',
  'windowId',
  'phaseTimeoutMs',
  'generatedAt',
  'approvals',
  'dryRun',
]);
const RUNNER_OWNED_KEYS = Object.freeze([
  'teamDir',
  'lockPath',
  'slotsDir',
  'fs',
  'probeChrome',
  'listSlots',
  'runProbes',
  'runOuterProbe',
  'runHostLoad',
  'now',
  'sleep',
  'setTimeout',
  'clearTimeout',
  'token',
  'pid',
  'owner',
  'task',
  'quiet',
  'rootPid',
  'probeBaseline',
  'baselineProbe',
  'baselineThroughput',
  'probeAggregate',
  'loadSamples',
  'onDrainSample',
  'drainPollMs',
  'drainMaxMs',
  'drainConsecutiveClean',
  'drainMinCleanIntervalMs',
  'drainMaxRounds',
  'preLockProbeMaxDeviation',
  'windowProbeMaxDeviation',
  'prePostDriftThreshold',
  'loadMaxPct',
  'healthPollMs',
  'postChromeWaitMs',
  'postChromePollMs',
  'inWindowTimeoutMs',
  'runInWindowTimeoutMs',
  'sampleCounts',
  'windowTelemetry',
  'signal',
]);
const ALLOWED_OPTION_KEYS = Object.freeze([...ORCHESTRATOR_OWNED_KEYS, ...RUNNER_OWNED_KEYS]);
const FORBIDDEN_OPTION_KEYS = Object.freeze([
  'thresholds',
  'thresholdsOverride',
  'thresholdsOverrideInput',
  'windowPolicy',
  'policy',
  'maxLoadPct',
  'minSampleCounts',
]);
const PROBE_AGGREGATE_MODES = new Set(['median', 'mean', 'min', 'max', 'first', 'single']);
const FS_REQUIRED_METHODS = Object.freeze(['existsSync', 'readFileSync', 'openSync', 'closeSync', 'renameSync', 'readdirSync']);
const IN_WINDOW_ARM_DRIVERS = Object.freeze(['runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill']);
// Mirrors M360 validatePrepOutput() constants so pre-lock prep refuses the same
// malformed outputs before any drain/lock happens.
const PREP_ALLOWED_KEYS = Object.freeze(['environment', 'evidenceLayers', 'disclosure', 'tierCounts']);
const PREP_FORBIDDEN_KEYS = Object.freeze([
  'outerMeta', 'windowValid', 'exclusiveWindow', 'windowValidChecks', 'windowValidFailedChecks',
  'thresholds', 'windowPolicy', 'policy', 'maxLoadPct', 'coldDeck', 'p0', 'pageErrors',
  'circuitDrill', 'intervalRuling', 'verdict', 'formalPass', 'overallPass',
]);
const PREP_REQUIRED_KEYS = Object.freeze(['environment', 'evidenceLayers', 'disclosure']);
const NUMERIC_KNOBS = Object.freeze([
  'drainPollMs',
  'drainMaxMs',
  'drainMinCleanIntervalMs',
  'drainMaxRounds',
  'preLockProbeMaxDeviation',
  'windowProbeMaxDeviation',
  'prePostDriftThreshold',
  'loadMaxPct',
  'healthPollMs',
  'postChromeWaitMs',
  'postChromePollMs',
  'inWindowTimeoutMs',
  'runInWindowTimeoutMs',
]);
const POSITIVE_TOLERANCE_KNOBS = Object.freeze([
  'preLockProbeMaxDeviation',
  'windowProbeMaxDeviation',
  'prePostDriftThreshold',
  'loadMaxPct',
]);
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS = Object.freeze([
  Object.freeze({
    id: 'pre-lock-prep',
    order: 0,
    lock: 'outside',
    orchestratorPhase: 'pre-lock-prep',
    description: '锁外预准备：调用一次 prepareWindow 驱动构建伴随输入（environment/evidenceLayers/disclosure/tierCounts?）；严格 JSON 快照并按 M360 同规则校验，失败则 exit 2，不排空、不建锁',
  }),
  Object.freeze({
    id: 'outer-pre-probe',
    order: 1,
    lock: 'outside',
    optional: true,
    description: '可选锁外 outerPre 探针（runOuterProbe 注入时）：未产出正有限值即 fail-closed 不建锁',
  }),
  Object.freeze({
    id: 'pre-lock-probe',
    order: 2,
    lock: 'outside',
    description: '锁前固定吞吐探针：相对冻结 probeBaseline 严格 < 预锁容差（默认 25%），PASS 才允许排空建锁',
  }),
  Object.freeze({
    id: 'drain',
    order: 3,
    lock: 'outside',
    description: '严格排空循环：chrome.lock 不存在、slots 活跃数=0、全局 chrome 进程=0，连续 2 轮干净且间隔 ≥5s；默认 15s/轮，最长 25min，超时绝不带污染建锁',
  }),
  Object.freeze({
    id: 'atomic-lock-create',
    order: 4,
    lock: 'acquire',
    description: '原子 wx 创建 chrome.lock（owner/task/pid/token/start/quiet/slotsBeforeLock/chromeBeforeLock）；EEXIST 即 abort，绝不触碰外来锁',
  }),
  Object.freeze({
    id: 'post-lock-recheck',
    order: 5,
    lock: 'held',
    description: '建锁后立即复核 slots/chrome；任一非 0 立即按归属 rename 释放并作废本轮',
  }),
  Object.freeze({
    id: 'pre-window-probe',
    order: 6,
    lock: 'held',
    description: '锁内 preWindow 探针：相对冻结基线 ±25%（比值 [0.75, 1.25]），失败则不进入窗内任务',
  }),
  Object.freeze({
    id: 'in-window-orchestrator-phases',
    order: 7,
    lock: 'held',
    phases: M2_WINDOW_IN_WINDOW_PHASE_IDS,
    description: 'M360 窗内 4 阶段（timing-abba / p0-dual-run / pageerror-sweep / circuit-drill）；驱动 ctx 附带 AbortSignal；4 阶段全部通过后 M360 停在 outer-meta 等待锁后最终 outerMeta，runner 交还控制权给 M378',
  }),
  Object.freeze({
    id: 'post-window-probe',
    order: 8,
    lock: 'held',
    description: '锁内 postWindow 探针：相对冻结基线 ±25%，并计算 inLock post/pre 漂移比（须 [0.75, 1.25]）',
  }),
  Object.freeze({
    id: 'load-aggregation',
    order: 9,
    lock: 'held',
    description: '宿主负载聚合：全部样本有限且 < 60%（allLoadsOk），不得伪造样本',
  }),
  Object.freeze({
    id: 'post-chrome-wait',
    order: 10,
    lock: 'held',
    description: '持锁等待 chrome 进程归零（默认最多 15s）得到 postChromeCount；超时非 0 即 windowValid=false',
  }),
  Object.freeze({
    id: 'release-by-ownership-rename',
    order: 11,
    lock: 'release',
    description: '核对 pid+token 归属后 rename 为 chrome.lock.released-<ts>；绝不删除、绝不动外来锁；释放后核 lockExistsAfterRelease=false',
  }),
  Object.freeze({
    id: 'outer-post-probe',
    order: 12,
    lock: 'outside',
    optional: true,
    description: '可选锁外 outerPost 探针（释放后）：计算 outer post/pre 漂移比',
  }),
  Object.freeze({
    id: 'outer-meta-finalize',
    order: 13,
    lock: 'released',
    description: 'M378 汇总 27 字段 outerMeta 并双复核 computeWindowValid + evaluateCleanWindow；outerMeta 深冻结',
  }),
  Object.freeze({
    id: 'post-window-orchestrator-phases',
    order: 14,
    lock: 'released',
    phases: Object.freeze(['outer-meta', 'cold-deck-binding', 'bundle-assembly', 'producer', 'evaluator']),
    description: '把最终 outerMeta 作为 M360 readOuterMeta 输入：verifyWindowOuterMeta 现场复核（同窗 sampleCounts 绑定）→ M344 冷卡组绑定 → M354 装配 → M346 producer → M339 evaluator；runner 另做 verifyWindowOuterMeta 直接对拍一致性检查',
  }),
]);

export const M2_FORMAL_WINDOW_RUN = Object.freeze({
  schemaVersion: M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  kind: M2_FORMAL_WINDOW_RUN_KIND,
  planSchemaVersion: M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION,
  planKind: M2_FORMAL_WINDOW_RUN_PLAN_KIND,
  lockPlanSchemaVersion: M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION,
  lockPlanKind: M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND,
  exitCodes: M2_FORMAL_WINDOW_RUN_EXIT_CODES,
  requiredOuterMetaFields: FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  sampleCountBlocks: M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS,
  telemetryKeys: M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS,
  driverModuleExport: M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT,
  orchestratorPhases: M2_WINDOW_PHASE_IDS,
  inWindowPhaseIds: M2_WINDOW_IN_WINDOW_PHASE_IDS,
  driverNames: M2_WINDOW_DRIVER_NAMES,
  lockProtocolSteps: M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS,
});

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
  if (!Array.isArray(value)) {
    let proto;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      return value;
    }
    // Only freeze plain objects/arrays: class instances such as AbortSignal
    // must stay mutable (freezing an AbortSignal breaks AbortController.abort).
    if (proto !== Object.prototype && proto !== null) return value;
  }
  seen.add(value);
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen);
    Object.freeze(value);
  }
  return value;
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function makeError(code, errorPath, message, source = 'formal-window-run') {
  return {
    source,
    code,
    path: errorPath === undefined || errorPath === '' ? '$' : String(errorPath),
    message,
  };
}

function safeNow(nowFn, fallback = 0) {
  try {
    const v = nowFn();
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function clampUpperThreshold(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return value < fallback ? value : fallback;
}

function positiveOrFallback(value, fallback) {
  return isPositiveFinite(value) ? value : fallback;
}

function nonNegativeOrFallback(value, fallback) {
  return isNonNegativeFinite(value) ? value : fallback;
}

// ---------------------------------------------------------------------------
// Strict JSON single-read snapshot (same discipline as M360 cloneStrict)
// ---------------------------------------------------------------------------

function pushSnapshotError(errors, code, errorPath, message) {
  errors.push({ code, path: errorPath === undefined || errorPath === '' ? '$' : errorPath, message });
}

function cloneStrict(value, valuePath, errors, seen, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      pushSnapshotError(errors, 'invalid-number', valuePath || '$', `${valuePath || '$'} 必须为有限数值（收到 ${describeValue(value)}）`);
      return undefined;
    }
    return value === 0 ? 0 : value;
  }
  if (type !== 'object') {
    pushSnapshotError(errors, 'invalid-type', valuePath || '$', `${valuePath || '$'} 必须为 JSON 值（收到 ${type}）`);
    return undefined;
  }
  if (depth > MAX_SNAPSHOT_DEPTH) {
    pushSnapshotError(errors, 'too-deep', valuePath || '$', `${valuePath || '$'} 超过最大嵌套深度 ${MAX_SNAPSHOT_DEPTH}`);
    return undefined;
  }
  if (seen.has(value)) {
    pushSnapshotError(errors, 'cyclic-input', valuePath || '$', `${valuePath || '$'} 存在循环引用（拒绝非 JSON 输入）`);
    return undefined;
  }
  seen.add(value);
  try {
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      pushSnapshotError(errors, 'unreadable-field', valuePath || '$', `${valuePath || '$'} 无法判定数组形态`);
      return undefined;
    }
    let symbols;
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) {
      pushSnapshotError(errors, 'unexpected-symbol-key', valuePath || '$', `${valuePath || '$'} 含 symbol 键（拒绝非 JSON 输入）`);
    }
    if (isArr) {
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        pushSnapshotError(errors, 'unreadable-field', valuePath || '$', `${valuePath || '$'} 无法枚举数组键`);
        return undefined;
      }
      let len;
      try {
        len = value.length;
      } catch {
        pushSnapshotError(errors, 'unreadable-field', valuePath || '$', `${valuePath || '$'} length 无法读取（getter/Proxy 抛错）`);
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
        pushSnapshotError(errors, 'invalid-type', valuePath || '$', `${valuePath || '$'} 数组长度非法`);
        return undefined;
      }
      for (const key of keys) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
          pushSnapshotError(errors, 'unexpected-field', `${valuePath || ''}.${key}`, `${valuePath || ''}.${key} 不是合法数组下标（拒绝额外属性）`);
        }
      }
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const itemPath = `${valuePath || ''}[${i}]`;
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
      pushSnapshotError(errors, 'non-plain-object', valuePath || '$', `${valuePath || '$'} 必须为普通对象（拒绝原型继承、Object.create(null) 与类实例）`);
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      pushSnapshotError(errors, 'unreadable-field', valuePath || '$', `${valuePath || '$'} 无法枚举键`);
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      const childPath = valuePath ? `${valuePath}.${key}` : key;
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
  return errors.slice(0, 8).map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ').slice(0, 1000);
}

// ---------------------------------------------------------------------------
// Option analysis (pure, never throws; shared by plan & execute)
// ---------------------------------------------------------------------------

function readOwnField(obj, key) {
  if (!hasOwn(obj, key)) return { present: false, readable: true, value: undefined };
  try {
    return { present: true, readable: true, value: obj[key] };
  } catch {
    return { present: true, readable: false, value: undefined };
  }
}

function validateFsObject(fsValue, errors) {
  if (!isPlainObject(fsValue)) {
    errors.push(makeError('invalid-option', 'fs', `fs 必须为 node:fs 兼容对象（收到 ${describeValue(fsValue)}）`));
    return;
  }
  for (const method of FS_REQUIRED_METHODS) {
    let isFn = false;
    try {
      isFn = typeof fsValue[method] === 'function';
    } catch {
      isFn = false;
    }
    if (!isFn) errors.push(makeError('invalid-option', `fs.${method}`, `fs.${method} 必须为函数`));
  }
  let writes = false;
  try {
    writes = typeof fsValue.writeFileSync === 'function' || typeof fsValue.writeSync === 'function';
  } catch {
    writes = false;
  }
  if (!writes) errors.push(makeError('invalid-option', 'fs.writeFileSync', 'fs 必须提供 writeFileSync 或 writeSync'));
}

function validateSampleCountsSidecar(sampleCountsValue, errors) {
  if (!isPlainObject(sampleCountsValue)) {
    errors.push(makeError('invalid-option', 'sampleCounts', `sampleCounts 必须为普通对象（收到 ${describeValue(sampleCountsValue)}）`));
    return null;
  }
  let symbols;
  try {
    symbols = Object.getOwnPropertySymbols(sampleCountsValue);
  } catch {
    symbols = [];
  }
  if (symbols.length > 0) {
    errors.push(makeError('invalid-option', 'sampleCounts', 'sampleCounts 含 symbol 键（拒绝非规范输入）'));
  }
  const out = {};
  let keys;
  try {
    keys = Object.keys(sampleCountsValue);
  } catch {
    errors.push(makeError('unreadable-field', 'sampleCounts', 'sampleCounts 键无法枚举'));
    return null;
  }
  for (const key of keys) {
    if (!M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS.includes(key)) {
      errors.push(makeError('invalid-option', `sampleCounts.${key}`, `sampleCounts 只接受四个规范块 ${M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS.join(', ')}（收到 ${describeValue(key)}）`));
      continue;
    }
    let value;
    try {
      value = sampleCountsValue[key];
    } catch {
      errors.push(makeError('unreadable-field', `sampleCounts.${key}`, `sampleCounts.${key} 无法读取（getter 抛错）`));
      continue;
    }
    if (!isNonNegativeInteger(value)) {
      errors.push(makeError('invalid-option', `sampleCounts.${key}`, `sampleCounts.${key} 必须为非负整数（收到 ${describeValue(value)}）`));
      continue;
    }
    out[key] = value;
  }
  return out;
}

function validateLoadSamplesOption(value, errorPath, errors, { allowObject = true } = {}) {
  if (isNonNegativeFinite(value)) return true;
  if (Array.isArray(value)) {
    let ok = true;
    for (const item of value) {
      if (!isNonNegativeFinite(item)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  if (allowObject && isPlainObject(value)) return true;
  errors.push(makeError('invalid-option', errorPath, `${errorPath} 必须为非负有限数值、非负有限数值数组或负载样本对象（收到 ${describeValue(value)}）`));
  return false;
}

function validateTelemetryObject(value, errors) {
  if (!isPlainObject(value)) {
    errors.push(makeError('invalid-option', 'windowTelemetry', `windowTelemetry 必须为普通对象或函数（收到 ${describeValue(value)}）`));
    return null;
  }
  const out = {};
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    errors.push(makeError('unreadable-field', 'windowTelemetry', 'windowTelemetry 键无法枚举'));
    return null;
  }
  for (const key of keys) {
    if (!M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS.includes(key)) {
      errors.push(makeError('unexpected-option', `windowTelemetry.${key}`, `windowTelemetry 未知字段 ${key}（只接受 ${M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS.join(', ')}）`));
      continue;
    }
    let child;
    try {
      child = value[key];
    } catch {
      errors.push(makeError('unreadable-field', `windowTelemetry.${key}`, `windowTelemetry.${key} 无法读取（getter 抛错）`));
      continue;
    }
    if (key === 'contextTrackingValid') {
      if (typeof child !== 'boolean') {
        errors.push(makeError('invalid-option', `windowTelemetry.${key}`, `windowTelemetry.${key} 必须为布尔值（收到 ${describeValue(child)}）`));
        continue;
      }
      out[key] = child;
    } else if (key === 'loadSamples') {
      if (validateLoadSamplesOption(child, `windowTelemetry.${key}`, errors, { allowObject: false })) {
        out[key] = Array.isArray(child) ? child.slice() : child;
      }
    } else {
      if (!isNonNegativeInteger(child)) {
        errors.push(makeError('invalid-option', `windowTelemetry.${key}`, `windowTelemetry.${key} 必须为非负整数（收到 ${describeValue(child)}）`));
        continue;
      }
      out[key] = child;
    }
  }
  return out;
}

function analyzeRunOptions(options) {
  const errors = [];
  const warnings = [];
  const fields = new Map();
  let optionsIsPlain = true;

  if (options === undefined) {
    // empty options
  } else if (!isPlainObject(options)) {
    optionsIsPlain = false;
    errors.push(makeError('invalid-options', '$', `runner options 必须为普通对象（收到 ${describeValue(options)}）`));
  }

  if (optionsIsPlain && options !== undefined) {
    try {
      if (Object.getOwnPropertySymbols(options).length > 0) {
        errors.push(makeError('unexpected-symbol-key', '$', 'options 含 symbol 键（拒绝非规范输入）'));
      }
    } catch {
      errors.push(makeError('unreadable-field', '$', 'options own keys 不可读（getter/Proxy 抛错）'));
    }
    let keys = [];
    try {
      keys = Object.keys(options);
    } catch {
      errors.push(makeError('unreadable-field', '$', 'options 键无法枚举（getter/Proxy 抛错）'));
      keys = [];
    }
    for (const key of keys) {
      if (FORBIDDEN_OPTION_KEYS.includes(key)) {
        errors.push(makeError('threshold-override-rejected', key, `options.${key} 被拒绝：M2 硬门阈值/窗口策略锁定，不接受任何覆盖（硬门零放宽）`));
        continue;
      }
      if (!ALLOWED_OPTION_KEYS.includes(key)) {
        errors.push(makeError('unexpected-option', key, `未知 options 字段 ${key}（只接受 ${ALLOWED_OPTION_KEYS.join(', ')}）`));
        continue;
      }
      const field = readOwnField(options, key);
      if (!field.readable) {
        errors.push(makeError('unreadable-field', key, `options.${key} 无法读取（getter 抛错）`));
        continue;
      }
      if (field.present && field.value !== undefined) fields.set(key, field.value);
    }
  }

  // ---- orchestrator-owned options: forwarded to buildM2WindowPlan (which
  // validates types and driver shape; forbidden/unknown keys never reach it).
  const m360Input = {};
  for (const key of ORCHESTRATOR_OWNED_KEYS) {
    if (fields.has(key)) m360Input[key] = fields.get(key);
  }
  let m360Plan = null;
  try {
    m360Plan = buildM2WindowPlan(m360Input);
  } catch (error) {
    errors.push(makeError('orchestrator-plan-threw', '$', `buildM2WindowPlan 抛错：${safeErrorMessage(error)}`));
  }
  if (m360Plan && Array.isArray(m360Plan.errors)) {
    for (const e of m360Plan.errors) {
      errors.push({
        source: typeof e.source === 'string' ? e.source : 'window-orchestrator',
        code: e.code,
        path: e.path,
        message: e.message,
      });
    }
  }
  if (m360Plan && Array.isArray(m360Plan.warnings)) {
    for (const w of m360Plan.warnings) if (typeof w === 'string') warnings.push(w);
  }

  const requestedDryRun = (() => {
    if (fields.has('dryRun')) return fields.get('dryRun') === false ? false : true;
    return true;
  })();
  const mode = requestedDryRun ? 'dry-run' : 'execute';

  // ---- runner-owned lock target
  let teamDir = null;
  let lockPath = null;
  let slotsDir = null;
  for (const [key, setter] of [['teamDir', (v) => { teamDir = v; }], ['lockPath', (v) => { lockPath = v; }], ['slotsDir', (v) => { slotsDir = v; }]]) {
    if (!fields.has(key)) continue;
    const value = fields.get(key);
    if (typeof value !== 'string' || value.trim().length === 0) {
      errors.push(makeError('invalid-option', key, `options.${key} 必须为非空字符串（收到 ${describeValue(value)}）`));
      continue;
    }
    setter(value);
  }
  const lockTargetConflict = teamDir !== null && (lockPath !== null || slotsDir !== null);
  if (lockTargetConflict) {
    errors.push(makeError('lock-target-conflict', 'teamDir', 'teamDir 不能与 lockPath/slotsDir 同时提供（拒绝矛盾锁目标）'));
  }

  // ---- runner-owned function injectables
  if (fields.has('probeChrome') && typeof fields.get('probeChrome') !== 'function') {
    errors.push(makeError('invalid-option', 'probeChrome', `options.probeChrome 必须为函数（收到 ${describeValue(fields.get('probeChrome'))}）`));
  }
  for (const key of ['listSlots', 'runOuterProbe', 'runHostLoad', 'now', 'sleep', 'setTimeout', 'clearTimeout', 'onDrainSample']) {
    if (fields.has(key) && typeof fields.get(key) !== 'function') {
      errors.push(makeError('invalid-option', key, `options.${key} 必须为函数（收到 ${describeValue(fields.get(key))}）`));
    }
  }
  if (fields.has('runProbes')) {
    const value = fields.get('runProbes');
    if (typeof value !== 'function' && !isPlainObject(value)) {
      errors.push(makeError('invalid-option', 'runProbes', `options.runProbes 必须为函数或 phase 键对象（收到 ${describeValue(value)}）`));
    }
  }
  if (fields.has('fs')) validateFsObject(fields.get('fs'), errors);

  // ---- token / pid / owner / task / quiet / rootPid
  if (fields.has('token')) {
    const value = fields.get('token');
    const ok = (typeof value === 'string' && value.length > 0) || typeof value === 'function';
    if (!ok) errors.push(makeError('invalid-option', 'token', `options.token 必须为非空字符串或返回非空字符串的函数（收到 ${describeValue(value)}）`));
  }
  if (fields.has('pid') && !(typeof fields.get('pid') === 'number' && Number.isInteger(fields.get('pid')) && fields.get('pid') > 0)) {
    errors.push(makeError('invalid-option', 'pid', `options.pid 必须为正整数（收到 ${describeValue(fields.get('pid'))}）`));
  }
  if (fields.has('rootPid') && !(typeof fields.get('rootPid') === 'number' && Number.isFinite(fields.get('rootPid')) && fields.get('rootPid') > 0)) {
    errors.push(makeError('invalid-option', 'rootPid', `options.rootPid 必须为正有限数值（收到 ${describeValue(fields.get('rootPid'))}）`));
  }
  for (const key of ['owner', 'task']) {
    if (fields.has(key) && (typeof fields.get(key) !== 'string' || fields.get(key).trim().length === 0)) {
      errors.push(makeError('invalid-option', key, `options.${key} 必须为非空字符串（收到 ${describeValue(fields.get(key))}）`));
    }
  }
  if (fields.has('quiet')) {
    const value = fields.get('quiet');
    const ok = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
    if (!ok) errors.push(makeError('invalid-option', 'quiet', `options.quiet 必须为布尔值或有限数值（收到 ${describeValue(value)}）`));
  }

  // ---- probe baseline (aliases) & aggregate
  let probeBaseline = null;
  const baselineNames = ['probeBaseline', 'baselineProbe', 'baselineThroughput'];
  const baselineValues = [];
  for (const name of baselineNames) {
    if (!fields.has(name)) continue;
    const value = fields.get(name);
    if (!isPositiveFinite(value)) {
      errors.push(makeError('invalid-option', name, `options.${name} 必须为正有限数值（收到 ${describeValue(value)}）`));
      continue;
    }
    baselineValues.push({ name, value });
  }
  if (baselineValues.length > 0) {
    const first = baselineValues[0].value;
    if (baselineValues.some((item) => item.value !== first)) {
      errors.push(makeError('conflicting-probe-baseline', 'probeBaseline', `probeBaseline 别名值不一致：${baselineValues.map((b) => `${b.name}=${b.value}`).join(', ')}`));
    }
    probeBaseline = first;
  }
  let probeAggregate = 'median';
  if (fields.has('probeAggregate')) {
    const value = fields.get('probeAggregate');
    if (typeof value !== 'string' || !PROBE_AGGREGATE_MODES.has(value)) {
      errors.push(makeError('invalid-option', 'probeAggregate', `options.probeAggregate 必须为 ${[...PROBE_AGGREGATE_MODES].join(', ')} 之一（收到 ${describeValue(value)}）`));
    } else {
      probeAggregate = value;
    }
  }

  // ---- numeric knobs
  for (const key of NUMERIC_KNOBS) {
    if (!fields.has(key)) continue;
    const value = fields.get(key);
    if (POSITIVE_TOLERANCE_KNOBS.includes(key)) {
      if (!isPositiveFinite(value)) errors.push(makeError('invalid-option', key, `options.${key} 必须为正有限数值（收到 ${describeValue(value)}）`));
    } else if (!isNonNegativeFinite(value)) {
      errors.push(makeError('invalid-option', key, `options.${key} 必须为非负有限数值（收到 ${describeValue(value)}）`));
    }
  }
  if (fields.has('drainConsecutiveClean')) {
    const value = fields.get('drainConsecutiveClean');
    if (!isNonNegativeInteger(value) || value < 1) {
      errors.push(makeError('invalid-option', 'drainConsecutiveClean', `options.drainConsecutiveClean 必须为正整数（收到 ${describeValue(value)}）`));
    }
  }
  if (fields.has('drainMaxRounds') && !isNonNegativeInteger(fields.get('drainMaxRounds'))) {
    errors.push(makeError('invalid-option', 'drainMaxRounds', `options.drainMaxRounds 必须为非负整数（收到 ${describeValue(fields.get('drainMaxRounds'))}）`));
  }
  if (fields.has('inWindowTimeoutMs') && fields.has('runInWindowTimeoutMs')
    && fields.get('inWindowTimeoutMs') !== fields.get('runInWindowTimeoutMs')) {
    errors.push(makeError('conflicting-in-window-timeout', 'inWindowTimeoutMs', 'inWindowTimeoutMs 与 runInWindowTimeoutMs 同时提供且不一致（拒绝矛盾超时配置）'));
  }
  if (fields.has('loadSamples')) {
    validateLoadSamplesOption(fields.get('loadSamples'), 'loadSamples', errors, { allowObject: true });
  }

  // ---- sampleCounts sidecar
  let sampleCounts = null;
  if (fields.has('sampleCounts')) {
    sampleCounts = validateSampleCountsSidecar(fields.get('sampleCounts'), errors);
  }

  // ---- windowTelemetry
  let windowTelemetry = null;
  if (fields.has('windowTelemetry')) {
    const value = fields.get('windowTelemetry');
    if (typeof value === 'function') windowTelemetry = value;
    else windowTelemetry = validateTelemetryObject(value, errors);
  }

  // ---- external AbortSignal-like
  let signal = null;
  if (fields.has('signal')) {
    const value = fields.get('signal');
    let okShape = false;
    try {
      okShape = value !== null && typeof value === 'object'
        && typeof value.aborted === 'boolean'
        && typeof value.addEventListener === 'function'
        && typeof value.removeEventListener === 'function';
    } catch {
      okShape = false;
    }
    if (!okShape) {
      errors.push(makeError('invalid-option', 'signal', 'options.signal 必须为 AbortSignal 兼容对象（aborted + addEventListener/removeEventListener）'));
    } else {
      signal = value;
    }
  }

  // ---- drivers view (functions; referenced, never cloned)
  let drivers = null;
  if (fields.has('drivers')) {
    const value = fields.get('drivers');
    if (isPlainObject(value)) {
      drivers = value;
    }
  }

  const view = {
    teamDir,
    lockPath,
    slotsDir,
    fs: fields.has('fs') ? fields.get('fs') : undefined,
    probeChrome: typeof fields.get('probeChrome') === 'function' ? fields.get('probeChrome') : null,
    listSlots: typeof fields.get('listSlots') === 'function' ? fields.get('listSlots') : null,
    runProbes: fields.has('runProbes') ? fields.get('runProbes') : undefined,
    runOuterProbe: typeof fields.get('runOuterProbe') === 'function' ? fields.get('runOuterProbe') : null,
    runHostLoad: typeof fields.get('runHostLoad') === 'function' ? fields.get('runHostLoad') : null,
    now: typeof fields.get('now') === 'function' ? fields.get('now') : null,
    sleep: typeof fields.get('sleep') === 'function' ? fields.get('sleep') : null,
    timerSet: typeof fields.get('setTimeout') === 'function' ? fields.get('setTimeout') : null,
    timerClear: typeof fields.get('clearTimeout') === 'function' ? fields.get('clearTimeout') : null,
    token: fields.has('token') ? fields.get('token') : undefined,
    pid: fields.has('pid') ? fields.get('pid') : undefined,
    owner: typeof fields.get('owner') === 'string' && fields.get('owner').length > 0 ? fields.get('owner') : M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER,
    task: typeof fields.get('task') === 'string' && fields.get('task').length > 0 ? fields.get('task') : M2_FORMAL_WINDOW_RUN_DEFAULT_TASK,
    quiet: fields.has('quiet') ? fields.get('quiet') : 1,
    rootPid: fields.has('rootPid') ? fields.get('rootPid') : undefined,
    probeBaseline: probeBaseline === null ? undefined : probeBaseline,
    probeAggregate,
    loadSamples: fields.has('loadSamples') ? fields.get('loadSamples') : undefined,
    onDrainSample: typeof fields.get('onDrainSample') === 'function' ? fields.get('onDrainSample') : null,
    drainPollMs: fields.has('drainPollMs') ? fields.get('drainPollMs') : undefined,
    drainMaxMs: fields.has('drainMaxMs') ? fields.get('drainMaxMs') : undefined,
    drainConsecutiveClean: fields.has('drainConsecutiveClean') ? fields.get('drainConsecutiveClean') : undefined,
    drainMinCleanIntervalMs: fields.has('drainMinCleanIntervalMs') ? fields.get('drainMinCleanIntervalMs') : undefined,
    drainMaxRounds: fields.has('drainMaxRounds') ? fields.get('drainMaxRounds') : undefined,
    preLockProbeMaxDeviation: fields.has('preLockProbeMaxDeviation') ? fields.get('preLockProbeMaxDeviation') : undefined,
    windowProbeMaxDeviation: fields.has('windowProbeMaxDeviation') ? fields.get('windowProbeMaxDeviation') : undefined,
    prePostDriftThreshold: fields.has('prePostDriftThreshold') ? fields.get('prePostDriftThreshold') : undefined,
    loadMaxPct: fields.has('loadMaxPct') ? fields.get('loadMaxPct') : undefined,
    healthPollMs: fields.has('healthPollMs') ? fields.get('healthPollMs') : undefined,
    postChromeWaitMs: fields.has('postChromeWaitMs') ? fields.get('postChromeWaitMs') : undefined,
    postChromePollMs: fields.has('postChromePollMs') ? fields.get('postChromePollMs') : undefined,
    inWindowTimeoutMs: fields.has('inWindowTimeoutMs')
      ? fields.get('inWindowTimeoutMs')
      : (fields.has('runInWindowTimeoutMs') ? fields.get('runInWindowTimeoutMs') : undefined),
    sampleCounts,
    windowTelemetry,
    signal,
    drivers,
  };

  const lockTarget = {
    explicit: !lockTargetConflict && (teamDir !== null || (lockPath !== null && slotsDir !== null)),
    teamDir,
    lockPath,
    slotsDir,
  };

  // Readiness items (missing requirements that block execute mode but leave a
  // dry-run plan inspectable, mirroring M360 missing-driver reporting).
  const missing = [];
  if (!lockTarget.explicit) {
    if (!lockTargetConflict) {
      const hasPaths = lockPath !== null || slotsDir !== null;
      missing.push({
        code: 'missing-lock-target',
        path: hasPaths ? (lockPath === null ? 'lockPath' : 'slotsDir') : 'teamDir',
        message: hasPaths
          ? '显式锁目标不完整：lockPath 与 slotsDir 必须同时提供（或只提供 teamDir）；绝不默认真实 .team/'
          : '执行模式必须显式提供 teamDir 或 lockPath + slotsDir；绝不默认真实 .team/',
      });
    }
  }
  if (view.probeChrome === null) {
    missing.push({ code: 'missing-injectable', path: 'probeChrome', message: '执行模式必须注入 probeChrome 函数（M378 契约；测试注入假实现）' });
  }
  if (probeBaseline === null) {
    missing.push({ code: 'missing-probe-baseline', path: 'probeBaseline', message: '执行模式必须提供正有限 probeBaseline（preLock/preWindow/postWindow 探针漂移基线）；否则无法判定干净窗' });
  }
  if (signal !== null && signal.aborted === true) {
    missing.push({ code: 'runner-aborted', path: 'signal', message: 'options.signal 已处于 aborted 状态：拒绝开始正式窗' });
  }
  if (m360Plan !== null && m360Plan.drivers && m360Plan.drivers.ready !== true) {
    const missingDrivers = Array.isArray(m360Plan.drivers.missing) ? m360Plan.drivers.missing : [];
    for (const name of missingDrivers) {
      missing.push({ code: 'missing-driver', path: `drivers.${name}`, message: `缺少必需驱动 ${name}（M360 六驱动契约；只生成计划请保持 dry-run）` });
    }
  }
  if (m360Plan === null) {
    missing.push({ code: 'missing-orchestrator-plan', path: 'drivers', message: 'M360 计划未能生成（driver/options 不可读）' });
  }

  const readiness = {
    ok: missing.length === 0,
    missing,
    checks: {
      lockTargetExplicit: lockTarget.explicit,
      probeChromeInjected: view.probeChrome !== null,
      probeBaselinePositive: probeBaseline !== null,
      driversReady: m360Plan !== null && m360Plan.drivers && m360Plan.drivers.ready === true,
      signalNotAborted: !(signal !== null && signal.aborted === true),
      reportsWriteByDefault: false,
      hardGateOverridesAccepted: false,
    },
  };

  return {
    errors,
    warnings,
    fields,
    view,
    m360Input,
    m360Plan,
    mode,
    requestedDryRun,
    lockTarget,
    readiness,
    probeBaseline,
    probeAggregate,
    sampleCounts,
    windowTelemetry,
    signal,
  };
}

function effectiveLockKnobs(view) {
  const d = FORMAL_WINDOW_LOCK_DEFAULTS;
  return {
    drainPollMs: Math.min(positiveOrFallback(view.drainPollMs, d.drainPollMs), d.drainPollMs),
    drainMaxMs: Math.min(nonNegativeOrFallback(view.drainMaxMs, d.drainMaxMs), d.drainMaxMs),
    drainConsecutiveClean: Math.max(d.drainConsecutiveClean, isNonNegativeInteger(view.drainConsecutiveClean) && view.drainConsecutiveClean >= 1 ? view.drainConsecutiveClean : d.drainConsecutiveClean),
    drainMinCleanIntervalMs: Math.max(nonNegativeOrFallback(view.drainMinCleanIntervalMs, d.drainMinCleanIntervalMs), d.drainMinCleanIntervalMs),
    preLockProbeMaxDeviation: clampUpperThreshold(view.preLockProbeMaxDeviation, d.preLockProbeMaxDeviation),
    windowProbeMaxDeviation: clampUpperThreshold(
      view.windowProbeMaxDeviation !== undefined ? view.windowProbeMaxDeviation : view.prePostDriftThreshold,
      d.windowProbeMaxDeviation,
    ),
    prePostDriftThreshold: clampUpperThreshold(view.prePostDriftThreshold, d.prePostDriftThreshold),
    loadMaxPct: clampUpperThreshold(view.loadMaxPct, d.loadMaxPct),
    healthPollMs: Math.min(nonNegativeOrFallback(view.healthPollMs, d.healthPollMs), d.healthPollMs),
    postChromeWaitMs: Math.min(nonNegativeOrFallback(view.postChromeWaitMs, d.postChromeWaitMs), d.postChromeWaitMs),
    postChromePollMs: Math.min(positiveOrFallback(view.postChromePollMs, d.postChromePollMs), d.postChromePollMs),
    inWindowTimeoutMs: isPositiveFinite(view.inWindowTimeoutMs) ? view.inWindowTimeoutMs : 0,
    probeAggregate: view.probeAggregate,
  };
}

function buildPlanFromAnalysis(analysis) {
  const {
    errors, warnings, m360Plan, mode, view, lockTarget, readiness, probeBaseline,
  } = analysis;
  const windowId = m360Plan && typeof m360Plan.windowId === 'string' ? m360Plan.windowId : M2_WINDOW_DEFAULT_WINDOW_ID;
  const generatedAt = m360Plan && typeof m360Plan.generatedAt === 'string' ? m360Plan.generatedAt : null;
  const phaseTimeoutMs = m360Plan && typeof m360Plan.phaseTimeoutMs === 'number' ? m360Plan.phaseTimeoutMs : M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS;
  const ok = errors.length === 0;
  const resolvePath = (p) => (typeof p === 'string' && p.length > 0 ? path.resolve(p) : null);

  const lockProtocol = {
    schemaVersion: M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION,
    kind: M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND,
    requiredOuterMetaFieldCount: FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length,
    requiredOuterMetaFields: [...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS],
    exitCodes: { ...FORMAL_WINDOW_LOCK_EXIT_CODES },
    defaults: { ...FORMAL_WINDOW_LOCK_DEFAULTS },
    configured: effectiveLockKnobs(view),
    probeBaseline: probeBaseline === null ? null : probeBaseline,
    lockTarget: {
      explicit: lockTarget.explicit === true,
      teamDir: resolvePath(lockTarget.teamDir),
      lockPath: lockTarget.lockPath !== null ? resolvePath(lockTarget.lockPath) : resolvePath(lockTarget.teamDir ? path.join(lockTarget.teamDir, 'chrome.lock') : null),
      slotsDir: lockTarget.slotsDir !== null ? resolvePath(lockTarget.slotsDir) : resolvePath(lockTarget.teamDir ? path.join(lockTarget.teamDir, 'slots') : null),
    },
    preconditions: [
      {
        id: 'explicit-lock-target',
        satisfied: lockTarget.explicit === true,
        detail: 'teamDir 或 lockPath + slotsDir 显式提供；绝不默认真实 .team/',
      },
      {
        id: 'probe-chrome-injected',
        satisfied: readiness.checks.probeChromeInjected === true,
        detail: 'probeChrome(ctx) 注入（返回 total/own/foreign 或进程列表）；driver 不内置 OS 进程枚举',
      },
      {
        id: 'probe-baseline-positive',
        satisfied: readiness.checks.probeBaselinePositive === true,
        detail: '正有限冻结探针基线；preLock/preWindow/postWindow 探针漂移均按此评估',
      },
      {
        id: 'drivers-ready',
        satisfied: readiness.checks.driversReady === true,
        detail: `M360 六驱动就绪：${M2_WINDOW_DRIVER_NAMES.join(', ')}`,
        missingDrivers: m360Plan && m360Plan.drivers && Array.isArray(m360Plan.drivers.missing) ? [...m360Plan.drivers.missing] : [],
      },
      {
        id: 'signal-not-aborted',
        satisfied: readiness.checks.signalNotAborted === true,
        detail: '外部 AbortSignal（若提供）未处于 aborted',
      },
      {
        id: 'hard-gate-thresholds-locked',
        satisfied: !errors.some((e) => e.code === 'threshold-override-rejected'),
        detail: '拒绝任何阈值/窗口策略覆盖（M2 20/25、40/50 与 clean-window 探针/漂移/负载门锁定）',
      },
      {
        id: 'reports-write-disabled',
        satisfied: true,
        detail: 'runner 库不写任何文件；CLI 默认拒绝写 reports/（仅 --allow-reports-write 显式放行）',
      },
    ],
    releasePolicy: {
      mode: 'rename',
      neverDelete: true,
      ownershipProof: 'pid+token',
      releasedNamePattern: 'chrome.lock.released-<ts>',
      foreignLockUntouched: true,
    },
    steps: M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.map((step) => ({
      id: step.id,
      order: step.order,
      lock: step.lock,
      optional: step.optional === true,
      orchestratorPhase: step.orchestratorPhase ?? null,
      phases: Array.isArray(step.phases) ? [...step.phases] : [],
      description: step.description,
    })),
  };

  return {
    ok,
    schemaVersion: M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION,
    kind: M2_FORMAL_WINDOW_RUN_PLAN_KIND,
    dryRun: true,
    mode,
    windowId,
    generatedAt,
    phaseTimeoutMs,
    ready: ok && readiness.ok === true,
    readiness,
    phases: m360Plan && Array.isArray(m360Plan.phases) ? m360Plan.phases : [],
    inWindowPhaseIds: [...M2_WINDOW_IN_WINDOW_PHASE_IDS],
    postWindowPhaseIds: ['outer-meta', 'cold-deck-binding', 'bundle-assembly', 'producer', 'evaluator'],
    drivers: m360Plan && m360Plan.drivers
      ? {
        required: [...m360Plan.drivers.required],
        provided: { ...m360Plan.drivers.provided },
        missing: [...m360Plan.drivers.missing],
        ready: m360Plan.drivers.ready === true,
      }
      : {
        required: [...M2_WINDOW_DRIVER_NAMES],
        provided: Object.fromEntries(M2_WINDOW_DRIVER_NAMES.map((name) => [name, false])),
        missing: [...M2_WINDOW_DRIVER_NAMES],
        ready: false,
      },
    orchestratorPlan: m360Plan,
    lockProtocol,
    lockedThresholds: {
      frameMs: { target: M2_THRESHOLDS.frameMs.target, upper: M2_THRESHOLDS.frameMs.upper },
      wallToSettled: { target: M2_THRESHOLDS.wallToSettled.target, upper: M2_THRESHOLDS.wallToSettled.upper },
    },
    games: {
      preferred: [...M2_FORMAL_PREFERRED_GAMES],
      sweep: [...M2_FORMAL_GAMES],
    },
    guards: {
      browserLaunchedByRunner: false,
      lockTouchedInDryRun: false,
      lockCreatedByRunner: false,
      reportsWrite: false,
      hardGateOverridesAccepted: false,
      telemetryFabricated: false,
    },
    errors,
    warnings,
  };
}

/**
 * Deterministic dry-run plan: M360 10 phases + chrome.lock protocol precheck.
 * Never invokes drivers/probes/clock, never touches fs or lock/slot paths.
 * @param {object} [options]
 */
export function buildM2FormalWindowRunPlan(options = {}) {
  return deepFreeze(buildPlanFromAnalysis(analyzeRunOptions(options)));
}

// ---------------------------------------------------------------------------
// Pre-lock prep validation (mirrors M360 validatePrepOutput fail-closed rules)
// ---------------------------------------------------------------------------

function validatePreparedWindow(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'pre-lock-prep-invalid-output', path: '$', message: 'prepareWindow 必须返回普通对象 { environment, evidenceLayers, disclosure, tierCounts? }' });
    return { ok: false, errors };
  }
  let keys;
  try {
    keys = Object.keys(raw);
  } catch {
    errors.push({ code: 'pre-lock-prep-invalid-output', path: '$', message: 'prepareWindow 返回值键无法枚举（getter/Proxy 抛错）' });
    return { ok: false, errors };
  }
  for (const key of keys) {
    if (PREP_FORBIDDEN_KEYS.includes(key)) {
      errors.push({ code: 'pre-lock-prep-forbidden-field', path: key, message: `prepareWindow 禁止提供 ${key}（窗口证据/阈值/裁决/臂数据由对应阶段与锁定模块负责）` });
    } else if (!PREP_ALLOWED_KEYS.includes(key)) {
      errors.push({ code: 'pre-lock-prep-unexpected-field', path: key, message: `prepareWindow 未知输出字段 ${key}（只接受 ${PREP_ALLOWED_KEYS.join(', ')}）` });
    }
  }
  for (const key of PREP_REQUIRED_KEYS) {
    if (!hasOwn(raw, key)) {
      errors.push({ code: 'pre-lock-prep-missing-field', path: key, message: `prepareWindow 缺少必需字段 ${key}` });
    } else if (!isPlainObject(raw[key])) {
      errors.push({ code: 'pre-lock-prep-invalid-output', path: key, message: `prepareWindow.${key} 必须为普通对象` });
    }
  }
  if (hasOwn(raw, 'tierCounts') && !isPlainObject(raw.tierCounts)) {
    errors.push({ code: 'pre-lock-prep-invalid-output', path: 'tierCounts', message: 'prepareWindow.tierCounts 若提供必须为普通对象' });
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// In-window helpers (abort-aware driver wrappers, outcome derivation)
// ---------------------------------------------------------------------------

function makeAbortError(label, signal) {
  let reason = '';
  try {
    const r = signal && signal.reason;
    if (r && typeof r.message === 'string' && r.message.length > 0) reason = `: ${r.message}`;
    else if (typeof r === 'string' && r.length > 0) reason = `: ${r}`;
  } catch {
    reason = '';
  }
  const error = new Error(`aborted while running ${label}${reason}`);
  error.name = 'M387AbortError';
  return error;
}

function abortReasonText(signal, fallback = 'aborted') {
  try {
    const r = signal && signal.reason;
    if (r && typeof r.message === 'string' && r.message.length > 0) return r.message;
    if (typeof r === 'string' && r.length > 0) return r;
  } catch {
    // ignore
  }
  return fallback;
}

function raceValueWithAbort(returned, signal) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      resolve(result);
    };
    const onAbort = () => finish({ kind: 'aborted' });
    if (signal.aborted) {
      finish({ kind: 'aborted' });
      return;
    }
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      // ignore listener failure; race below still resolves on driver settlement
    }
    Promise.resolve(returned).then(
      (value) => finish({ kind: 'ok', value }),
      (error) => finish({ kind: 'threw', error }),
    );
  });
}

function invokeWithTimeoutAndAbort(fn, ctx, timeoutMs, signal, timerSet, timerClear) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try { timerClear(timer); } catch { /* ignore */ }
      }
      try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      resolve(result);
    };
    const onAbort = () => finish({ kind: 'aborted' });
    if (signal.aborted) {
      finish({ kind: 'aborted' });
      return;
    }
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      // ignore
    }
    if (timeoutMs > 0) {
      try {
        timer = timerSet(() => finish({ kind: 'timeout' }), timeoutMs);
      } catch {
        timer = null;
      }
    }
    let returned;
    try {
      returned = fn(ctx);
    } catch (error) {
      finish({ kind: 'threw', error });
      return;
    }
    Promise.resolve(returned).then(
      (value) => finish({ kind: 'ok', value }),
      (error) => finish({ kind: 'threw', error }),
    );
  });
}

function deriveTimingSampleCount(raw) {
  if (Array.isArray(raw)) return raw.length;
  if (isPlainObject(raw) && Array.isArray(raw.samples)) return raw.samples.length;
  return null;
}

function derivePageErrorsTotal(raw) {
  if (raw === undefined || raw === null) return null;
  try {
    const built = buildM2PageErrorSection(raw);
    if (built && built.ok === true && built.section && isNonNegativeInteger(built.section.pageErrorsTotal)) {
      return built.section.pageErrorsTotal;
    }
  } catch {
    // fail closed: caller keeps pageErrorsTotal null
  }
  return null;
}

function computeSampleCounts({ measuredCold, sidecar }) {
  const counts = {};
  const provenance = {};
  const missing = [];
  const conflicts = [];
  for (const block of M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS) {
    const hasSidecar = isPlainObject(sidecar) && hasOwn(sidecar, block);
    if (block === 'cold-deck') {
      if (measuredCold === null || measuredCold === undefined) continue;
      if (hasSidecar && sidecar[block] !== measuredCold) {
        conflicts.push(`sampleCounts.cold-deck 侧车=${sidecar[block]} 与实测冷卡组样本数 ${measuredCold} 冲突（禁止覆盖实测值）`);
      }
      counts[block] = measuredCold;
      provenance[block] = 'measured:cold-deck-samples';
    } else if (hasSidecar) {
      counts[block] = sidecar[block];
      provenance[block] = 'injected-sidecar';
    } else {
      counts[block] = 0;
      provenance[block] = 'missing-recorded-as-0';
      missing.push(block);
    }
  }
  return { counts, provenance, missing, conflicts };
}

function isValidTelemetryLoadSamples(value) {
  if (isNonNegativeFinite(value)) return true;
  if (!Array.isArray(value)) return false;
  let ok = true;
  for (const item of value) {
    if (!isNonNegativeFinite(item)) {
      ok = false;
      break;
    }
  }
  return ok;
}

async function resolveWindowTelemetry(source, ctx, addWarning) {
  if (source === undefined || source === null) return { fields: {}, aborted: false };
  let raw;
  if (typeof source === 'function') {
    let returned;
    try {
      returned = source(ctx);
    } catch (error) {
      addWarning(`windowTelemetry provider 抛错：${safeErrorMessage(error)}；context 遥测字段保持缺失（fail-closed）`);
      return { fields: {}, aborted: false };
    }
    const raced = await raceValueWithAbort(returned, ctx.signal);
    if (raced.kind === 'aborted') return { fields: {}, aborted: true };
    if (raced.kind === 'threw') {
      addWarning(`windowTelemetry provider 抛错：${safeErrorMessage(raced.error)}；context 遥测字段保持缺失（fail-closed）`);
      return { fields: {}, aborted: false };
    }
    raw = raced.value;
  } else {
    raw = source;
  }
  const snap = strictSnapshotJson(raw);
  if (!snap.ok || !isPlainObject(snap.value)) {
    addWarning('windowTelemetry 必须产出严格 JSON 普通对象；本次不采信任何 context 遥测字段（fail-closed）');
    return { fields: {}, aborted: false };
  }
  const obj = snap.value;
  const fields = {};
  for (const key of Object.keys(obj)) {
    if (!M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS.includes(key)) {
      addWarning(`windowTelemetry 未知字段 ${key} 已忽略（只接受 ${M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS.join(', ')}）`);
      continue;
    }
    const value = obj[key];
    if (key === 'contextTrackingValid') {
      if (typeof value !== 'boolean') {
        addWarning('windowTelemetry.contextTrackingValid 必须为布尔值；已忽略该字段');
        continue;
      }
      fields[key] = value;
    } else if (key === 'loadSamples') {
      if (!isValidTelemetryLoadSamples(value)) {
        addWarning('windowTelemetry.loadSamples 必须为非负有限数值或数组；已忽略该字段');
        continue;
      }
      fields[key] = Array.isArray(value) ? value.slice() : value;
    } else if (!isNonNegativeInteger(value)) {
      addWarning(`windowTelemetry.${key} 必须为非负整数；已忽略该字段`);
    } else {
      fields[key] = value;
    }
  }
  return { fields, aborted: false };
}

function mapOrchestratorErrors(orchestratorResult) {
  const list = orchestratorResult && Array.isArray(orchestratorResult.errors) ? orchestratorResult.errors : [];
  const mapped = [];
  for (const e of list) {
    if (!isPlainObject(e)) continue;
    const entry = {
      source: 'window-orchestrator',
      phase: typeof e.phase === 'string' ? e.phase : null,
      code: typeof e.code === 'string' ? e.code : 'orchestrator-error',
      path: typeof e.path === 'string' ? e.path : '$',
      message: typeof e.message === 'string' ? e.message : describeValue(e.message),
    };
    if (typeof e.driver === 'string') entry.driver = e.driver;
    if (e.details !== undefined) {
      const snap = strictSnapshotJson(e.details);
      if (snap.ok) entry.details = snap.value;
    }
    mapped.push(entry);
  }
  return mapped;
}

function summarizeOrchestratorFailure(result) {
  if (!result || typeof result !== 'object') return 'orchestrator failed without result';
  const errors = Array.isArray(result.errors) ? result.errors : [];
  if (errors.length > 0) {
    const first = errors[0];
    const phase = first && typeof first.phase === 'string' ? first.phase : 'orchestrator';
    const code = first && typeof first.code === 'string' ? first.code : 'error';
    const message = first && typeof first.message === 'string' ? first.message : '';
    return `${phase}/${code}: ${message}`.slice(0, 800);
  }
  const status = result.state && typeof result.state.status === 'string' ? result.state.status : 'unknown';
  return `orchestrator failed (state=${status})`;
}

function buildOrchestratorSummary(result) {
  const artifacts = isPlainObject(result.artifacts) ? result.artifacts : {};
  return {
    ok: result.ok === true,
    schemaVersion: result.schemaVersion ?? null,
    kind: result.kind ?? null,
    dryRun: result.dryRun === true,
    executed: result.executed === true,
    windowId: result.windowId ?? null,
    generatedAt: result.generatedAt ?? null,
    state: result.state ?? null,
    phases: Array.isArray(result.phases) ? result.phases : [],
    outerMetaVerification: result.outerMetaVerification ?? null,
    verdictCrossCheck: result.verdictCrossCheck ?? null,
    formalPass: result.formalPass === true,
    overallPass: result.overallPass === true,
    errors: Array.isArray(result.errors) ? result.errors : [],
    warnings: Array.isArray(result.warnings) ? result.warnings : [],
    artifactsSummary: {
      hasPrep: artifacts.prep !== null && artifacts.prep !== undefined,
      hasColdDeckReport: artifacts.coldDeckReport !== null && artifacts.coldDeckReport !== undefined,
      hasP0Report: artifacts.p0Report !== null && artifacts.p0Report !== undefined,
      hasPageErrors: artifacts.pageErrors !== null && artifacts.pageErrors !== undefined,
      hasCircuitDrill: artifacts.circuitDrill !== null && artifacts.circuitDrill !== undefined,
    },
  };
}

function compareVerification(direct, m360) {
  const reasons = [];
  if (!direct || !m360) {
    reasons.push('verification object missing');
    return { consistent: false, reasons };
  }
  const fields = ['ok', 'windowValid', 'exclusiveWindow', 'structureOk', 'expectedColdSamples'];
  for (const key of fields) {
    if (direct[key] !== m360[key]) reasons.push(`${key}: direct=${describeValue(direct[key])} m360=${describeValue(m360[key])}`);
  }
  const directFailed = Array.isArray(direct.failedChecks) ? direct.failedChecks : [];
  const m360Failed = Array.isArray(m360.failedChecks) ? m360.failedChecks : [];
  if (JSON.stringify(directFailed) !== JSON.stringify(m360Failed)) {
    reasons.push(`failedChecks: direct=${JSON.stringify(directFailed)} m360=${JSON.stringify(m360Failed)}`);
  }
  const codes = (verif) => (Array.isArray(verif.errors) ? verif.errors : [])
    .map((e) => (e && typeof e.code === 'string' ? e.code : 'unknown'))
    .sort();
  const directCodes = codes(direct);
  const m360Codes = codes(m360);
  if (JSON.stringify(directCodes) !== JSON.stringify(m360Codes)) {
    reasons.push(`errorCodes: direct=${JSON.stringify(directCodes)} m360=${JSON.stringify(m360Codes)}`);
  }
  return { consistent: reasons.length === 0, reasons };
}

function mergeWarnings(...lists) {
  const out = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.length > 0 && !out.includes(item)) out.push(item);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Main entry: dry-run by default; dryRun:false runs the full formal window
// ---------------------------------------------------------------------------

/**
 * Run the M2 formal window end-to-end (M378 lock protocol + M360 orchestrator).
 * Defaults to dry-run (plan only, zero side effects).
 * @param {object} [options]
 * @returns {Promise<object>} deep-frozen summary
 */
export async function runM2FormalWindowEndToEnd(options = {}) {
  const analysis = analyzeRunOptions(options);
  const plan = deepFreeze(buildPlanFromAnalysis(analysis));

  if (analysis.mode !== 'execute') {
    const ok = plan.ok === true;
    return deepFreeze({
      ok,
      schemaVersion: M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
      kind: M2_FORMAL_WINDOW_RUN_KIND,
      dryRun: true,
      executed: false,
      mode: 'dry-run',
      stage: 'dry-run',
      exitCode: ok ? M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS : M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR,
      formalPass: false,
      windowValid: false,
      windowId: plan.windowId,
      generatedAt: plan.generatedAt,
      plan,
      lock: null,
      outerMeta: null,
      outerMetaVerification: null,
      outerMetaConsistency: null,
      orchestrator: null,
      bundle: null,
      report: null,
      verdict: null,
      sampleCounts: null,
      sampleCountsProvenance: null,
      sampleCountsMissingBlocks: null,
      errors: plan.errors,
      warnings: plan.warnings,
      guards: plan.guards,
      notes: [
        'dry-run：仅输出 M360 10 阶段计划与 chrome.lock 协议预检计划；不调用任何驱动/探针、不创建锁文件、不读写 fs、不启动浏览器、不写 reports/；formalPass 恒为 false',
      ],
    });
  }

  const finalize = (extra) => {
    const errors = Array.isArray(extra.errors) ? extra.errors : [];
    const ok = extra.ok === true;
    const formalPass = extra.formalPass === true;
    const exitCode = typeof extra.exitCode === 'number' ? extra.exitCode : M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    return deepFreeze({
      ok,
      schemaVersion: M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
      kind: M2_FORMAL_WINDOW_RUN_KIND,
      dryRun: false,
      executed: extra.executed === true,
      mode: 'execute',
      stage: extra.stage,
      exitCode,
      formalPass,
      windowValid: extra.windowValid === true,
      windowId: plan.windowId,
      generatedAt: extra.generatedAt ?? (plan.generatedAt ?? null),
      plan,
      lock: extra.lock ?? null,
      outerMeta: extra.outerMeta ?? null,
      outerMetaVerification: extra.outerMetaVerification ?? null,
      outerMetaConsistency: extra.outerMetaConsistency ?? null,
      orchestrator: extra.orchestrator ?? null,
      bundle: extra.bundle ?? null,
      report: extra.report ?? null,
      verdict: extra.verdict ?? null,
      sampleCounts: extra.sampleCounts ?? null,
      sampleCountsProvenance: extra.sampleCountsProvenance ?? null,
      sampleCountsMissingBlocks: extra.sampleCountsMissingBlocks ?? null,
      errors,
      warnings: mergeWarnings(plan.warnings, extra.warnings || []),
      guards: {
        browserLaunchedByRunner: false,
        lockCreatedByRunner: false,
        reportsWrite: false,
        hardGateOverridesAccepted: false,
        telemetryFabricated: false,
        ...(extra.guards || {}),
      },
      notes: extra.notes ?? [],
    });
  };

  // ---- preflight (no side effects): options, drivers, lock target, baseline
  const preflightErrors = [...plan.errors];
  if (plan.ok === true && plan.ready !== true) {
    for (const item of plan.readiness.missing) {
      preflightErrors.push(makeError(item.code, item.path, item.message));
    }
  }
  if (preflightErrors.length > 0 || plan.ready !== true) {
    return finalize({
      stage: 'preflight',
      executed: false,
      errors: preflightErrors,
      guards: { preflightRefusedBeforeSideEffects: true },
    });
  }

  const view = analysis.view;
  const drivers = view.drivers;
  const nowFn = view.now || (() => Date.now());
  const timerSet = view.timerSet || ((fn, ms) => setTimeout(fn, ms));
  const timerClear = view.timerClear || ((id) => clearTimeout(id));
  const sleepFn = view.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const phaseTimeoutMs = plan.phaseTimeoutMs;

  let runGeneratedAt = plan.generatedAt;
  if (runGeneratedAt === null || runGeneratedAt === undefined) {
    const t = safeNow(nowFn, NaN);
    runGeneratedAt = Number.isFinite(t) ? new Date(t).toISOString() : undefined;
  }

  const runnerWarnings = [];
  const addWarning = (text) => {
    if (typeof text === 'string' && text.length > 0 && !runnerWarnings.includes(text)) runnerWarnings.push(text);
  };

  // ---- abort wiring (external signal + M378 in-window signal)
  const runAbort = new AbortController();
  const externalSignal = view.signal;
  let externalAborted = false;
  const onExternalAbort = () => {
    externalAborted = true;
    if (!runAbort.signal.aborted) runAbort.abort(new Error('runner aborted by external signal'));
  };
  if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  const cleanupExternal = () => {
    if (externalSignal) {
      try { externalSignal.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
    }
  };

  try {
    // ---- 0. resolve driver functions once before any side effect (guards stateful getters)
    const resolvedDrivers = {};
    for (const name of ['prepareWindow', ...IN_WINDOW_ARM_DRIVERS, 'readOuterMeta']) {
      let fn = null;
      try {
        fn = drivers[name];
      } catch {
        fn = null;
      }
      if (typeof fn !== 'function') {
        return finalize({
          stage: 'preflight',
          executed: false,
          errors: [makeError('missing-driver', `drivers.${name}`, `驱动 ${name} 不是函数（执行前复核失败；拒绝在驱动缺失时进入锁协议）`)],
        });
      }
      resolvedDrivers[name] = fn;
    }

    // ---- 1. pre-lock prep (outside the lock, runs ONCE)
    const prepCtx = deepFreeze({
      windowId: plan.windowId,
      games: { preferred: M2_FORMAL_PREFERRED_GAMES.slice(), sweep: M2_FORMAL_GAMES.slice() },
      phaseId: 'pre-lock-prep',
      inWindow: false,
      timeoutMs: phaseTimeoutMs,
      signal: runAbort.signal,
    });
    const prepStart = safeNow(nowFn, NaN);
    const prepOutcome = await invokeWithTimeoutAndAbort(
      resolvedDrivers.prepareWindow,
      prepCtx,
      phaseTimeoutMs,
      runAbort.signal,
      timerSet,
      timerClear,
    );
    const prepDurationMs = (() => {
      const end = safeNow(nowFn, NaN);
      return Number.isFinite(prepStart) && Number.isFinite(end) ? Math.max(0, end - prepStart) : null;
    })();
    let preparedWindow = null;
    if (prepOutcome.kind === 'aborted') {
      cleanupExternal();
      return finalize({
        stage: 'pre-lock-prep',
        executed: false,
        errors: [makeError(externalAborted ? 'runner-aborted' : 'pre-lock-prep-aborted', 'drivers.prepareWindow', `锁外预准备被中止：${abortReasonText(runAbort.signal)}`)],
        warnings: runnerWarnings,
      });
    }
    if (prepOutcome.kind === 'timeout') {
      cleanupExternal();
      return finalize({
        stage: 'pre-lock-prep',
        executed: false,
        errors: [makeError('pre-lock-prep-timeout', 'drivers.prepareWindow', `prepareWindow 超过单阶段时间预算 ${phaseTimeoutMs}ms（锁外预准备失败，不建锁）`)],
        warnings: runnerWarnings,
      });
    }
    if (prepOutcome.kind === 'threw') {
      cleanupExternal();
      return finalize({
        stage: 'pre-lock-prep',
        executed: false,
        errors: [makeError('pre-lock-prep-driver-threw', 'drivers.prepareWindow', `prepareWindow 抛错：${safeErrorMessage(prepOutcome.error)}`)],
        warnings: runnerWarnings,
      });
    }
    {
      const snap = strictSnapshotJson(prepOutcome.value);
      if (!snap.ok) {
        cleanupExternal();
        return finalize({
          stage: 'pre-lock-prep',
          executed: false,
          errors: [makeError('pre-lock-prep-invalid-json', 'drivers.prepareWindow', `prepareWindow 输出不是严格 JSON：${summarizeSnapshotErrors(snap.errors)}`)],
          warnings: runnerWarnings,
        });
      }
      const validation = validatePreparedWindow(snap.value);
      if (!validation.ok) {
        cleanupExternal();
        return finalize({
          stage: 'pre-lock-prep',
          executed: false,
          errors: validation.errors.map((e) => makeError(e.code, `prepareWindow.${e.path === '$' ? '' : e.path}`, e.message)),
          warnings: runnerWarnings,
        });
      }
      preparedWindow = deepFreeze(snap.value);
    }

    // ---- 2. in-window orchestration state
    let resolveEntered;
    const enteredPromise = new Promise((resolve) => { resolveEntered = resolve; });
    let resolveOuterMeta;
    let rejectOuterMeta;
    const outerMetaPromise = new Promise((resolve, reject) => {
      resolveOuterMeta = resolve;
      rejectOuterMeta = reject;
    });
    outerMetaPromise.catch(() => {});
    let outerMetaSettled = false;
    const settleOuterMeta = (fn, value) => {
      if (outerMetaSettled) return;
      outerMetaSettled = true;
      fn(value);
    };

    const captured = new Map();
    const windowState = {
      inWindowInvoked: false,
      orchestratorStarted: false,
      orchestratorPromise: null,
      orchestratorResult: null,
      orchestratorError: null,
      orchestratorSettled: false,
      internalError: null,
      timingSampleCount: null,
      sampleCountsInfo: null,
      pageErrorsTotal: null,
      telemetryFields: null,
    };
    let inWindowCtxSignal = null;

    const wrappedDrivers = {};
    wrappedDrivers.prepareWindow = async () => {
      if (runAbort.signal.aborted) throw makeAbortError('prepareWindow', runAbort.signal);
      return preparedWindow;
    };
    for (const name of IN_WINDOW_ARM_DRIVERS) {
      const original = resolvedDrivers[name];
      wrappedDrivers[name] = async (phaseCtx) => {
        if (runAbort.signal.aborted) throw makeAbortError(name, runAbort.signal);
        const driverCtx = deepFreeze({ ...phaseCtx, signal: runAbort.signal });
        let returned;
        try {
          returned = original(driverCtx);
        } catch (error) {
          throw error;
        }
        const raced = await raceValueWithAbort(returned, runAbort.signal);
        if (raced.kind === 'aborted') throw makeAbortError(name, runAbort.signal);
        if (raced.kind === 'threw') throw raced.error;
        const snap = strictSnapshotJson(raced.value);
        if (snap.ok) {
          const frozen = deepFreeze(snap.value);
          captured.set(name, frozen);
          return frozen;
        }
        return raced.value;
      };
    }
    wrappedDrivers.readOuterMeta = async () => {
      resolveEntered();
      const outerMetaFromSignal = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          try { runAbort.signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
          fn(value);
        };
        const onAbort = () => finish(reject, makeAbortError('readOuterMeta', runAbort.signal));
        if (runAbort.signal.aborted) {
          finish(reject, makeAbortError('readOuterMeta', runAbort.signal));
          return;
        }
        try {
          runAbort.signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // ignore
        }
        outerMetaPromise.then(
          (value) => finish(resolve, value),
          (error) => finish(reject, error),
        );
      });
      return outerMetaFromSignal;
    };

    const buildAbortOutcome = () => {
      const timedOut = !externalAborted && inWindowCtxSignal !== null && inWindowCtxSignal.aborted === true;
      const message = externalAborted
        ? 'runner aborted by external signal (in-window task stopped via ctx.signal)'
        : timedOut
          ? 'in-window task aborted by lock-driver signal (timeout/abort)'
          : `in-window task aborted: ${abortReasonText(runAbort.signal)}`;
      return deepFreeze({
        exitCode: timedOut ? 124 : 2,
        fatalError: message,
      });
    };

    const buildFailureOutcomeFromOrchestrator = async (orchestratorResult) => {
      const phases = orchestratorResult && Array.isArray(orchestratorResult.phases) ? orchestratorResult.phases : [];
      const phasePassed = (id) => phases.some((p) => p && p.id === id && p.status === 'passed');
      if (phasePassed('timing-abba')) {
        windowState.timingSampleCount = deriveTimingSampleCount(captured.get('runColdDeckArm'));
      }
      if (phasePassed('pageerror-sweep')) {
        windowState.pageErrorsTotal = derivePageErrorsTotal(captured.get('runPageErrorSweep'));
      }
      if (!runAbort.signal.aborted) {
        const tel = await resolveWindowTelemetry(
          analysis.windowTelemetry,
          deepFreeze({ windowId: plan.windowId, signal: runAbort.signal, phasesPassed: false }),
          addWarning,
        );
        windowState.telemetryFields = tel.fields;
      }
      const outcome = {
        exitCode: 1,
        fatalError: summarizeOrchestratorFailure(orchestratorResult),
      };
      if (windowState.pageErrorsTotal !== null) outcome.pageErrorsTotal = windowState.pageErrorsTotal;
      if (windowState.timingSampleCount !== null) {
        const info = computeSampleCounts({ measuredCold: windowState.timingSampleCount, sidecar: analysis.sampleCounts });
        windowState.sampleCountsInfo = info;
        if (info.conflicts.length === 0) outcome.sampleCounts = info.counts;
      }
      if (windowState.telemetryFields) Object.assign(outcome, windowState.telemetryFields);
      return deepFreeze(outcome);
    };

    const runInWindow = async (ctx) => {
      windowState.inWindowInvoked = true;
      inWindowCtxSignal = ctx && ctx.signal ? ctx.signal : null;
      const onCtxAbort = () => {
        if (!runAbort.signal.aborted) runAbort.abort(new Error('lock window abort signal (timeout/abort)'));
      };
      if (inWindowCtxSignal) {
        if (inWindowCtxSignal.aborted) onCtxAbort();
        else inWindowCtxSignal.addEventListener('abort', onCtxAbort, { once: true });
      }
      try {
        if (runAbort.signal.aborted) return buildAbortOutcome();

        windowState.orchestratorStarted = true;
        const m360Options = {
          dryRun: false,
          drivers: wrappedDrivers,
          windowId: plan.windowId,
          phaseTimeoutMs,
        };
        if (runGeneratedAt !== undefined) m360Options.generatedAt = runGeneratedAt;
        if (plan.orchestratorPlan && plan.orchestratorPlan.approvals !== null && plan.orchestratorPlan.approvals !== undefined) {
          m360Options.approvals = plan.orchestratorPlan.approvals;
        }
        let promise;
        try {
          promise = runM2FormalWindow(m360Options);
        } catch (error) {
          windowState.orchestratorError = error;
          windowState.orchestratorSettled = true;
          promise = Promise.resolve({ __threw: error });
        }
        windowState.orchestratorPromise = promise;
        const settledPromise = promise.then(
          (result) => {
            if (result && result.__threw) {
              windowState.orchestratorError = result.__threw;
              return { kind: 'orchestrator-error', error: result.__threw };
            }
            windowState.orchestratorResult = result;
            windowState.orchestratorSettled = true;
            return { kind: 'settled', result };
          },
          (error) => {
            windowState.orchestratorError = error;
            windowState.orchestratorSettled = true;
            return { kind: 'orchestrator-error', error };
          },
        );

        const raceOutcome = await new Promise((resolve) => {
          let done = false;
          const finish = (value) => {
            if (done) return;
            done = true;
            resolve(value);
          };
          enteredPromise.then(() => finish({ kind: 'entered' }));
          settledPromise.then((value) => finish(value));
          if (runAbort.signal.aborted) {
            finish({ kind: 'aborted' });
          } else {
            try {
              runAbort.signal.addEventListener('abort', () => finish({ kind: 'aborted' }), { once: true });
            } catch {
              // ignore
            }
          }
        });

        if (raceOutcome.kind === 'aborted') {
          return buildAbortOutcome();
        }
        if (raceOutcome.kind === 'entered') {
          if (runAbort.signal.aborted) return buildAbortOutcome();
          const timingCount = deriveTimingSampleCount(captured.get('runColdDeckArm'));
          windowState.timingSampleCount = timingCount;
          if (timingCount === null) {
            windowState.internalError = 'timing-abba passed but cold-deck sample count unavailable (fail-closed)';
            return deepFreeze({ exitCode: 2, fatalError: windowState.internalError });
          }
          const sampleInfo = computeSampleCounts({ measuredCold: timingCount, sidecar: analysis.sampleCounts });
          windowState.sampleCountsInfo = sampleInfo;
          if (sampleInfo.conflicts.length > 0) {
            const message = sampleInfo.conflicts.join('; ');
            windowState.internalError = message;
            return deepFreeze({ exitCode: 2, fatalError: message });
          }
          const telemetry = await resolveWindowTelemetry(
            analysis.windowTelemetry,
            deepFreeze({ windowId: plan.windowId, signal: runAbort.signal, phasesPassed: true }),
            addWarning,
          );
          if (telemetry.aborted || runAbort.signal.aborted) return buildAbortOutcome();
          windowState.telemetryFields = telemetry.fields;
          const pageErrorsTotal = derivePageErrorsTotal(captured.get('runPageErrorSweep'));
          windowState.pageErrorsTotal = pageErrorsTotal;
          if (pageErrorsTotal === null) {
            addWarning('pageErrorsTotal 无法从 pageerror-sweep 驱动输出派生；outerMeta 将保持 null 并 fail-closed');
          }
          const outcome = {
            exitCode: 0,
            functionalPass: true,
            sampleCounts: sampleInfo.counts,
            ...telemetry.fields,
          };
          if (pageErrorsTotal !== null) outcome.pageErrorsTotal = pageErrorsTotal;
          return deepFreeze(outcome);
        }
        if (raceOutcome.kind === 'orchestrator-error') {
          if (!runAbort.signal.aborted) runAbort.abort(new Error('orchestrator threw'));
          return deepFreeze({
            exitCode: 1,
            fatalError: `orchestrator threw: ${safeErrorMessage(raceOutcome.error)}`,
          });
        }
        // settled with failure before outer-meta
        const orchestratorResult = raceOutcome.result;
        if (orchestratorResult && orchestratorResult.ok === true) {
          windowState.internalError = 'orchestrator reported ok before outer-meta verification (fail-closed)';
          const message = windowState.internalError;
          if (!runAbort.signal.aborted) runAbort.abort(new Error(message));
          return deepFreeze({ exitCode: 2, fatalError: message });
        }
        const failureOutcome = await buildFailureOutcomeFromOrchestrator(orchestratorResult);
        if (!runAbort.signal.aborted) runAbort.abort(new Error('in-window phases failed'));
        return failureOutcome;
      } finally {
        if (inWindowCtxSignal) {
          try { inWindowCtxSignal.removeEventListener('abort', onCtxAbort); } catch { /* ignore */ }
        }
      }
    };

    // ---- 3. run the M378 lock protocol with the in-window orchestrator
    const lockOptions = {
      teamDir: view.teamDir ?? undefined,
      lockPath: view.lockPath ?? undefined,
      slotsDir: view.slotsDir ?? undefined,
      probeChrome: view.probeChrome,
      runInWindow,
      windowId: plan.windowId,
      owner: view.owner,
      task: view.task,
      quiet: view.quiet,
      probeBaseline: view.probeBaseline,
      probeAggregate: view.probeAggregate,
    };
    if (view.fs !== undefined) lockOptions.fs = view.fs;
    if (view.token !== undefined) lockOptions.token = view.token;
    if (view.pid !== undefined) lockOptions.pid = view.pid;
    if (view.rootPid !== undefined) lockOptions.rootPid = view.rootPid;
    if (view.listSlots !== null) lockOptions.listSlots = view.listSlots;
    if (view.runProbes !== undefined) lockOptions.runProbes = view.runProbes;
    if (view.runOuterProbe !== null) lockOptions.runOuterProbe = view.runOuterProbe;
    if (view.runHostLoad !== null) lockOptions.runHostLoad = view.runHostLoad;
    if (view.now !== null) lockOptions.now = view.now;
    if (view.sleep !== null) lockOptions.sleep = view.sleep;
    if (view.timerSet !== null) lockOptions.setTimeout = view.timerSet;
    if (view.timerClear !== null) lockOptions.clearTimeout = view.timerClear;
    if (view.loadSamples !== undefined) lockOptions.loadSamples = view.loadSamples;
    if (view.onDrainSample !== null) lockOptions.onDrainSample = view.onDrainSample;
    for (const key of [
      'drainPollMs', 'drainMaxMs', 'drainConsecutiveClean', 'drainMinCleanIntervalMs', 'drainMaxRounds',
      'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'prePostDriftThreshold', 'loadMaxPct',
      'healthPollMs', 'postChromeWaitMs', 'postChromePollMs', 'inWindowTimeoutMs',
    ]) {
      if (view[key] !== undefined) lockOptions[key] = view[key];
    }

    let lockOutcome = null;
    let lockError = null;
    try {
      lockOutcome = await runFormalWindowLockDriver(lockOptions);
    } catch (error) {
      lockError = error;
    }

    // ---- 4. hand the final outerMeta to M360 phase 5 and await completion
    let orchestratorResult = null;
    let orchestratorThrew = null;
    if (windowState.orchestratorStarted) {
      if (externalAborted) {
        settleOuterMeta(rejectOuterMeta, new Error('runner aborted by external signal'));
      } else if (lockOutcome !== null) {
        settleOuterMeta(resolveOuterMeta, lockOutcome.outerMeta);
      } else {
        settleOuterMeta(rejectOuterMeta, new Error('lock driver failed before outerMeta was produced'));
      }
      try {
        orchestratorResult = await windowState.orchestratorPromise;
        if (orchestratorResult && orchestratorResult.__threw) {
          orchestratorThrew = orchestratorResult.__threw;
          orchestratorResult = null;
        }
      } catch (error) {
        orchestratorThrew = orchestratorThrew || error;
      }
      if (orchestratorResult === null && windowState.orchestratorResult) orchestratorResult = windowState.orchestratorResult;
    }
    if (!runAbort.signal.aborted) runAbort.abort(new Error('runner finished'));

    const lockSummary = lockOutcome !== null
      ? {
        ok: lockOutcome.ok === true,
        windowValid: lockOutcome.windowValid === true,
        aborted: lockOutcome.aborted ?? null,
        abortedMessage: lockOutcome.abortedMessage ?? null,
        release: lockOutcome.release,
        drain: lockOutcome.drain,
        inWindow: lockOutcome.inWindow,
      }
      : null;
    const outerMeta = lockOutcome !== null ? lockOutcome.outerMeta : null;
    const orchestratorSummary = orchestratorResult !== null ? buildOrchestratorSummary(orchestratorResult) : null;
    const outerMetaVerification = orchestratorResult !== null ? (orchestratorResult.outerMetaVerification ?? null) : null;

    let outerMetaConsistency = null;
    if (outerMeta !== null && outerMetaVerification !== null) {
      const expectedColdSamples = windowState.timingSampleCount;
      let directVerify = null;
      const reasons = [];
      if (expectedColdSamples === null) {
        reasons.push('measured cold-deck sample count unavailable for direct verifyWindowOuterMeta cross-check');
      } else {
        try {
          directVerify = verifyWindowOuterMeta(outerMeta, { expectedColdSamples });
        } catch (error) {
          reasons.push(`direct verifyWindowOuterMeta threw: ${safeErrorMessage(error)}`);
        }
      }
      const comparison = compareVerification(directVerify, outerMetaVerification);
      for (const r of comparison.reasons) reasons.push(r);
      const missingFields = FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.filter((field) => !hasOwn(outerMeta, field));
      outerMetaConsistency = {
        consistent: comparison.consistent === true && reasons.length === 0,
        reasons,
        requiredFieldCount: FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length,
        missingFields,
        lockWindowValid: lockOutcome !== null && lockOutcome.windowValid === true,
        m360VerifyOk: outerMetaVerification.ok === true,
        m360VerifyWindowValid: outerMetaVerification.windowValid === true,
        directVerifyOk: directVerify !== null && directVerify.ok === true,
        directVerifyWindowValid: directVerify !== null && directVerify.windowValid === true,
        expectedColdSamples,
      };
    }

    const sampleCountsOut = outerMeta !== null ? (outerMeta.sampleCounts ?? null) : null;
    const sampleCountsInfo = windowState.sampleCountsInfo;

    // ---- 5. decide the structured outcome
    const refusalBase = {
      lock: lockSummary,
      outerMeta,
      outerMetaVerification,
      outerMetaConsistency,
      orchestrator: orchestratorSummary,
      sampleCounts: sampleCountsOut,
      sampleCountsProvenance: sampleCountsInfo ? sampleCountsInfo.provenance : null,
      sampleCountsMissingBlocks: sampleCountsInfo ? sampleCountsInfo.missing : null,
      windowValid: outerMeta !== null && outerMeta.windowValid === true,
      generatedAt: orchestratorResult && typeof orchestratorResult.generatedAt === 'string' ? orchestratorResult.generatedAt : runGeneratedAt,
      warnings: runnerWarnings,
    };

    if (lockError !== null) {
      return finalize({
        ...refusalBase,
        stage: 'lock-window',
        executed: true,
        errors: [makeError('lock-driver-error', 'runFormalWindowLockDriver', `runFormalWindowLockDriver 抛错：${safeErrorMessage(lockError)}`)],
      });
    }
    if (!windowState.inWindowInvoked) {
      const abortedCode = lockOutcome && lockOutcome.aborted ? lockOutcome.aborted : null;
      return finalize({
        ...refusalBase,
        stage: 'lock-window',
        executed: true,
        errors: [{
          ...makeError('lock-window-aborted', 'chrome.lock-protocol', lockOutcome && lockOutcome.abortedMessage ? lockOutcome.abortedMessage : `lock protocol stopped before in-window task (aborted=${describeValue(abortedCode)})`),
          aborted: abortedCode,
        }],
      });
    }
    if (!windowState.orchestratorStarted) {
      return finalize({
        ...refusalBase,
        stage: 'lock-window',
        executed: true,
        errors: [{
          ...makeError(externalAborted ? 'runner-aborted' : 'in-window-aborted', 'runInWindow', externalAborted ? 'runner aborted by external signal before orchestrator start' : `in-window task aborted before orchestrator start (aborted=${describeValue(lockOutcome && lockOutcome.aborted)})`),
          aborted: lockOutcome && lockOutcome.aborted ? lockOutcome.aborted : null,
        }],
      });
    }
    if (orchestratorThrew !== null) {
      return finalize({
        ...refusalBase,
        stage: 'orchestrator',
        executed: true,
        errors: [makeError('orchestrator-threw', 'runM2FormalWindow', `M360 编排器抛错：${safeErrorMessage(orchestratorThrew)}`)],
      });
    }
    if (orchestratorResult === null) {
      return finalize({
        ...refusalBase,
        stage: 'orchestrator',
        executed: true,
        errors: [makeError('orchestrator-missing-result', 'runM2FormalWindow', 'M360 未返回结果对象（fail-closed）')],
      });
    }

    if (orchestratorResult.ok !== true) {
      const mapped = mapOrchestratorErrors(orchestratorResult);
      if (mapped.length === 0) {
        mapped.push(makeError('orchestrator-failed', '$', summarizeOrchestratorFailure(orchestratorResult), 'window-orchestrator'));
      }
      if (externalAborted) {
        mapped.unshift(makeError('runner-aborted', 'signal', '外部 AbortSignal 在运行结束前触发：窗内任务经 ctx.signal 中止并拒绝把本次运行判为成功（锁仍按归属释放）', 'formal-window-run'));
      }
      return finalize({
        ...refusalBase,
        stage: 'orchestrator',
        executed: true,
        errors: mapped,
      });
    }

    // M360 reported ok=true: enforce every runner-side invariant before green.
    const guardErrors = [];
    if (externalAborted) {
      guardErrors.push(makeError('runner-aborted', 'signal', '外部 AbortSignal 在运行结束前触发：拒绝把本次运行判为成功', 'formal-window-run'));
    }
    if (!lockOutcome || lockOutcome.ok !== true || lockOutcome.windowValid !== true) {
      guardErrors.push(makeError('window-not-valid', 'outerMeta.windowValid', 'M378 最终 outerMeta 未判 windowValid=true（拒绝采信 M360 通过结论）', 'formal-window-run'));
    }
    if (!outerMetaVerification || outerMetaVerification.ok !== true) {
      guardErrors.push(makeError('outer-meta-verification-failed', 'outerMetaVerification', 'M360 verifyWindowOuterMeta 未通过（拒绝采信 M360 通过结论）', 'formal-window-run'));
    }
    if (outerMetaConsistency === null || outerMetaConsistency.consistent !== true) {
      guardErrors.push(makeError('outer-meta-verification-inconsistent', 'outerMetaConsistency', `runner 直接 verifyWindowOuterMeta 对拍与 M360 结果不一致：${outerMetaConsistency ? outerMetaConsistency.reasons.join('; ') : 'consistency record missing'}`, 'formal-window-run'));
    }
    if (!lockOutcome || !lockOutcome.release || lockOutcome.release.released !== true || lockOutcome.release.lockExistsAfterRelease !== false) {
      guardErrors.push(makeError('lock-not-released', 'lock.release', 'chrome.lock 未按归属 rename 释放或释放后仍存在（拒绝判成功）', 'formal-window-run'));
    }
    if (orchestratorResult.bundle === null || orchestratorResult.report === null || orchestratorResult.verdict === null) {
      guardErrors.push(makeError('missing-formal-outputs', 'orchestrator', 'M360 报告完成但缺少 bundle/report/verdict（拒绝判成功）', 'formal-window-run'));
    }
    if (orchestratorResult.verdict && orchestratorResult.formalPass !== (orchestratorResult.verdict.formalPass === true)) {
      guardErrors.push(makeError('formal-pass-inconsistent', 'orchestrator.formalPass', 'M360 formalPass 字段与 verdict.formalPass 不一致（拒绝判成功）', 'formal-window-run'));
    }
    if (guardErrors.length > 0) {
      return finalize({
        ...refusalBase,
        stage: 'guards',
        executed: true,
        errors: guardErrors,
      });
    }

    const formalPass = orchestratorResult.verdict.formalPass === true;
    return finalize({
      ...refusalBase,
      ok: true,
      stage: 'complete',
      executed: true,
      formalPass,
      exitCode: formalPass ? M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS : M2_FORMAL_WINDOW_RUN_EXIT_CODES.EVALUATOR_REJECT,
      windowValid: true,
      bundle: orchestratorResult.bundle,
      report: orchestratorResult.report,
      verdict: orchestratorResult.verdict,
      errors: [],
      notes: formalPass
        ? ['正式窗端到端完成：M378 outerMeta 通过 M360 verifyWindowOuterMeta，M354→M346→M339 全链产出且 evaluator formalPass=true（真实测量证据仍以本次注入驱动为准）']
        : ['正式窗端到端完成并产出报告/裁决，但 M339 evaluator 现场裁决 formalPass=false（report produced + evaluator REJECT，exit 1）；窗口本身有效，结论按 evaluator 裁决'],
    });
  } finally {
    cleanupExternal();
    if (!runAbort.signal.aborted) runAbort.abort(new Error('runner finished'));
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE = `usage: node tools/m2/formal-window-run.mjs [options]

纯 Node M2 正式窗端到端 runner（M378 锁协议 + M360 编排器；不启动浏览器，默认 dry-run）：
  --run                          执行正式窗（默认 dry-run：只输出阶段计划与 chrome.lock 协议预检计划，零副作用）
  --team-dir <dir>               .team 目录（chrome.lock + slots/ 的父目录；与 --lock-path/--slots-dir 互斥）
  --lock-path <path>             显式 chrome.lock 路径（须与 --slots-dir 同时提供）
  --slots-dir <dir>              显式 slots 目录（须与 --lock-path 同时提供）
  --driver-module <path>         --run 必需：ESM 模块，导出 createFormalWindowRunDeps(cli) 或 default 函数，
                                 返回可注入 options（drivers/probeChrome/runProbes/...；可同步或异步）
  --window-id <id>               窗口 ID（默认 ${M2_WINDOW_DEFAULT_WINDOW_ID}）
  --owner <name>                 锁内容 owner（默认 ${M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER}）
  --task <name>                  锁内容 task（默认 ${M2_FORMAL_WINDOW_RUN_DEFAULT_TASK}）
  --probe-baseline <n>           冻结探针基线（正有限数；执行模式必需）
  --probe-aggregate <mode>       median|mean|min|max|first|single（默认 median）
  --phase-timeout-ms <n>         M360 单阶段超时（默认 ${M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS}）
  --in-window-timeout-ms <n>     M378 窗内任务超时（0=禁用；默认 0）
  --generated-at <iso>           generatedAt（默认取虚拟/注入时钟）
  --sample-counts <path>         可选 sampleCounts 侧车 JSON（cold-battle/steady-deck/steady-battle；
                                 cold-deck 由实测样本数强制；支持 { sampleCounts: {...} } 包装）
  --out <path|->                 汇总结果 JSON 输出（默认 - 写到 stdout；exit 2 时不写任何输出）
  --verdict-out <path|->         可选 evaluator 裁决输出（仅 --run）
  --verdict-format json|markdown 裁决输出格式（默认 json；仅 --verdict-out）
  --allow-reports-write          显式允许写入 reports/ 目录（默认拒绝，exit 2 零落盘）
  --help, -h                     显示本帮助

退出码：0=dry-run 计划成功，或正式窗产出报告且 M339 evaluator formalPass=true；
1=正式窗产出报告/裁决但 evaluator REJECT；2=用法/选项/预检/锁协议/窗内阶段/outerMeta 复核/
编排失败或拒绝写 reports/（exit 2 不写任何输出，结构化拒绝 JSON 写 stderr）。`;

function takeValue(token, next) {
  if (next === undefined || next.startsWith('--')) throw new Error(`${token} requires a value`);
  return next;
}

function parsePositiveNumber(token, raw) {
  const value = Number(raw);
  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${token} must be a positive finite number`);
  }
  return value;
}

function parseFiniteNumber(token, raw, { integer = false, positive = false, nonNegative = false } = {}) {
  const value = Number(raw);
  if (typeof raw !== 'string' || raw.trim() === '' || !Number.isFinite(value)) {
    throw new Error(`${token} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) throw new Error(`${token} must be an integer`);
  if (positive && value <= 0) throw new Error(`${token} must be positive`);
  if (nonNegative && value < 0) throw new Error(`${token} must be non-negative`);
  return value;
}

export function parseArgs(argv) {
  const args = {
    run: false,
    teamDir: null,
    lockPath: null,
    slotsDir: null,
    driverModule: null,
    windowId: null,
    owner: null,
    task: null,
    probeBaseline: null,
    probeAggregate: null,
    phaseTimeoutMs: null,
    inWindowTimeoutMs: null,
    generatedAt: null,
    sampleCountsPath: null,
    outPath: null,
    verdictOutPath: null,
    verdictFormat: 'json',
    verdictFormatSet: false,
    allowReportsWrite: false,
    help: false,
  };
  const valueFlags = {
    '--team-dir': 'teamDir',
    '--lock-path': 'lockPath',
    '--slots-dir': 'slotsDir',
    '--driver-module': 'driverModule',
    '--window-id': 'windowId',
    '--owner': 'owner',
    '--task': 'task',
    '--generated-at': 'generatedAt',
    '--sample-counts': 'sampleCountsPath',
    '--out': 'outPath',
    '--verdict-out': 'verdictOutPath',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (hasOwn(valueFlags, token)) {
      args[valueFlags[token]] = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--probe-baseline') {
      args.probeBaseline = parsePositiveNumber(token, takeValue(token, argv[i + 1]));
      i += 1;
    } else if (token === '--probe-aggregate') {
      const value = takeValue(token, argv[i + 1]);
      if (!PROBE_AGGREGATE_MODES.has(value)) throw new Error(`--probe-aggregate must be one of ${[...PROBE_AGGREGATE_MODES].join(', ')}`);
      args.probeAggregate = value;
      i += 1;
    } else if (token === '--phase-timeout-ms') {
      args.phaseTimeoutMs = parseFiniteNumber(token, takeValue(token, argv[i + 1]), { integer: true, positive: true });
      i += 1;
    } else if (token === '--in-window-timeout-ms') {
      args.inWindowTimeoutMs = parseFiniteNumber(token, takeValue(token, argv[i + 1]), { integer: true, nonNegative: true });
      i += 1;
    } else if (token === '--verdict-format') {
      const value = takeValue(token, argv[i + 1]);
      if (value !== 'json' && value !== 'markdown') throw new Error('--verdict-format must be json or markdown');
      args.verdictFormat = value;
      args.verdictFormatSet = true;
      i += 1;
    } else if (token === '--run') {
      args.run = true;
    } else if (token === '--allow-reports-write') {
      args.allowReportsWrite = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!args.help) {
    if (args.teamDir !== null && (args.lockPath !== null || args.slotsDir !== null)) {
      throw new Error('--team-dir 不能与 --lock-path/--slots-dir 同时提供（拒绝矛盾锁目标）');
    }
    if ((args.lockPath !== null) !== (args.slotsDir !== null)) {
      throw new Error('--lock-path 与 --slots-dir 必须同时提供');
    }
    if (args.run) {
      if (args.teamDir === null && args.lockPath === null) throw new Error('--run 需要显式 --team-dir 或 --lock-path + --slots-dir（绝不默认真实 .team/）');
      if (args.driverModule === null) throw new Error('--run 需要 --driver-module <path>');
      if (args.probeBaseline === null) throw new Error('--run 需要 --probe-baseline <n>');
    } else {
      if (args.verdictOutPath !== null) throw new Error('--verdict-out requires --run');
      if (args.verdictFormatSet) throw new Error('--verdict-format requires --verdict-out');
    }
    if (args.verdictFormatSet && args.verdictOutPath === null) throw new Error('--verdict-format requires --verdict-out');
  }
  return args;
}

const CASE_INSENSITIVE_PATHS = process.platform === 'win32';

function pathComparisonKey(resolvedPath) {
  return CASE_INSENSITIVE_PATHS ? resolvedPath.toLowerCase() : resolvedPath;
}

function writeOutputFiles(files) {
  if (files.length === 0) return;
  const staged = [];
  try {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      fs.mkdirSync(path.dirname(file.resolvedPath), { recursive: true });
      const tmpPath = `${file.resolvedPath}.m387tmp-${process.pid}-${i}`;
      fs.writeFileSync(tmpPath, file.content, 'utf8');
      staged.push({ tmpPath, resolvedPath: file.resolvedPath, renamed: false });
    }
    for (const entry of staged) {
      fs.renameSync(entry.tmpPath, entry.resolvedPath);
      entry.renamed = true;
    }
  } catch (error) {
    for (const entry of staged) {
      if (!entry.renamed) {
        try {
          fs.unlinkSync(entry.tmpPath);
        } catch {
          // ignore cleanup failure (temp output file only; never a lock file)
        }
      }
    }
    throw error;
  }
}

async function defaultLoadDriverModule(absolutePath) {
  return import(pathToFileURL(absolutePath).href);
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr.write(`error: ${error.message}\n${USAGE}\n`);
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS;
  }

  const outTarget = args.outPath === null ? '-' : args.outPath;
  const verdictTarget = args.verdictOutPath;
  const stdoutTargets = [outTarget, verdictTarget].filter((p) => p === '-').length;
  if (stdoutTargets > 1) {
    stderr.write('error: --out 与 --verdict-out 不能同时输出到 stdout (-)\n');
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
  }

  // Validate every output target BEFORE running anything (fail fast, zero side
  // effects on refused reports/ writes or input overwrite attempts).
  const inputPaths = [];
  if (args.sampleCountsPath !== null) inputPaths.push(args.sampleCountsPath);
  const fileOutputsPlan = [];
  const seenTargets = new Map();
  const planTarget = (targetPath, label) => {
    const guard = checkWritableTarget(targetPath, {
      cwd,
      label,
      inputPaths,
      allowReportsWrite: args.allowReportsWrite,
    });
    if (!guard.ok) {
      stderr.write(`error: ${guard.message}\n`);
      return false;
    }
    const resolvedKey = pathComparisonKey(guard.resolved);
    const overwrittenInput = inputPaths.find((inputPath) => inputPath && inputPath !== '-'
      && pathComparisonKey(path.resolve(cwd, inputPath)) === resolvedKey);
    if (overwrittenInput !== undefined) {
      stderr.write(`error: refusing to overwrite input file with ${label} (${guard.resolved})\n`);
      return false;
    }
    if (seenTargets.has(resolvedKey)) {
      stderr.write(`error: ${label} 与 ${seenTargets.get(resolvedKey)} 指向同一文件（${guard.resolved}）\n`);
      return false;
    }
    seenTargets.set(resolvedKey, label);
    fileOutputsPlan.push({ label, resolvedPath: guard.resolved });
    return true;
  };
  if (outTarget !== '-' && !planTarget(outTarget, '--out')) return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
  if (verdictTarget !== null && verdictTarget !== '-' && !planTarget(verdictTarget, '--verdict-out')) return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;

  // Read the optional sampleCounts sidecar (JSON input, read-only).
  let cliSampleCounts = null;
  if (args.sampleCountsPath !== null) {
    let text;
    try {
      text = fs.readFileSync(path.resolve(cwd, args.sampleCountsPath), 'utf8');
    } catch (error) {
      stderr.write(`error: cannot read --sample-counts: ${error.message}\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    let parsed;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
      stderr.write(`error: invalid JSON in --sample-counts: ${error.message}\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    if (isPlainObject(parsed) && hasOwn(parsed, 'sampleCounts') && isPlainObject(parsed.sampleCounts)) {
      cliSampleCounts = parsed.sampleCounts;
    } else {
      cliSampleCounts = parsed;
    }
  }

  let runnerOptions = {};
  if (args.run) {
    const cliContext = deepFreeze({
      windowId: args.windowId,
      teamDir: args.teamDir,
      lockPath: args.lockPath,
      slotsDir: args.slotsDir,
      owner: args.owner,
      task: args.task,
      probeBaseline: args.probeBaseline,
      probeAggregate: args.probeAggregate,
      phaseTimeoutMs: args.phaseTimeoutMs,
      inWindowTimeoutMs: args.inWindowTimeoutMs,
      generatedAt: args.generatedAt,
      allowReportsWrite: args.allowReportsWrite,
    });
    const loader = typeof io.loadDriverModule === 'function' ? io.loadDriverModule : defaultLoadDriverModule;
    let mod;
    try {
      mod = await loader(path.resolve(cwd, args.driverModule), cliContext);
    } catch (error) {
      stderr.write(`error: cannot load --driver-module ${args.driverModule}: ${safeErrorMessage(error)}\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    const factory = (() => {
      if (mod && typeof mod[M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT] === 'function') return mod[M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT];
      if (typeof mod === 'function') return mod;
      if (mod && typeof mod.default === 'function') return mod.default;
      return null;
    })();
    if (factory === null) {
      stderr.write(`error: --driver-module ${args.driverModule} 必须导出 ${M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT}(cli) 或 default 函数\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    let deps;
    try {
      deps = await factory(cliContext);
    } catch (error) {
      stderr.write(`error: driver module factory threw: ${safeErrorMessage(error)}\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    if (!isPlainObject(deps)) {
      stderr.write(`error: driver module factory 必须返回普通对象（收到 ${describeValue(deps)}）\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    try {
      runnerOptions = { ...deps };
    } catch (error) {
      stderr.write(`error: cannot read driver module deps: ${safeErrorMessage(error)}
`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    const conflicts = [];
    const safeJson = (value) => {
      try {
        const text = JSON.stringify(value);
        return text === undefined ? 'undefined' : text;
      } catch {
        return '[unserializable]';
      }
    };
    const applyCli = (key, value) => {
      if (value === null || value === undefined) return;
      if (hasOwn(runnerOptions, key) && runnerOptions[key] !== undefined) {
        const left = safeJson(runnerOptions[key]);
        const right = safeJson(value);
        if (left !== right) {
          conflicts.push(makeError('conflicting-input', key, `CLI 参数 ${key}=${right} 与 driver module 提供的 ${key}=${left} 不一致（拒绝矛盾来源）`, 'formal-window-run-cli'));
          return;
        }
      }
      runnerOptions[key] = value;
    };
    applyCli('teamDir', args.teamDir);
    applyCli('lockPath', args.lockPath);
    applyCli('slotsDir', args.slotsDir);
    applyCli('windowId', args.windowId);
    applyCli('owner', args.owner);
    applyCli('task', args.task);
    applyCli('probeBaseline', args.probeBaseline);
    applyCli('probeAggregate', args.probeAggregate);
    applyCli('phaseTimeoutMs', args.phaseTimeoutMs);
    applyCli('inWindowTimeoutMs', args.inWindowTimeoutMs);
    applyCli('generatedAt', args.generatedAt);
    applyCli('sampleCounts', cliSampleCounts);
    if (conflicts.length > 0) {
      stderr.write('error: CLI 与 driver module 输入冲突；未执行正式窗\n');
      stderr.write(`${JSON.stringify({ ok: false, stage: 'preflight', exitCode: 2, errors: conflicts, warnings: [] }, null, 2)}\n`);
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    runnerOptions.dryRun = false;
  } else {
    runnerOptions = {
      dryRun: true,
      teamDir: args.teamDir,
      lockPath: args.lockPath,
      slotsDir: args.slotsDir,
      windowId: args.windowId,
      owner: args.owner,
      task: args.task,
      probeBaseline: args.probeBaseline,
      probeAggregate: args.probeAggregate,
      phaseTimeoutMs: args.phaseTimeoutMs,
      inWindowTimeoutMs: args.inWindowTimeoutMs,
      generatedAt: args.generatedAt,
      sampleCounts: cliSampleCounts,
    };
  }
  // Drop nulls so the runner sees only explicitly supplied options.
  const options = {};
  for (const key of Object.keys(runnerOptions)) {
    if (runnerOptions[key] !== null && runnerOptions[key] !== undefined) options[key] = runnerOptions[key];
  }

  let result;
  try {
    result = await runM2FormalWindowEndToEnd(options);
  } catch (error) {
    stderr.write(`error: runner threw unexpectedly: ${safeErrorMessage(error)}\n`);
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
  }

  if (result.exitCode === M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR) {
    const refusal = {
      ok: false,
      schemaVersion: result.schemaVersion,
      kind: result.kind,
      dryRun: result.dryRun,
      executed: result.executed,
      stage: result.stage,
      exitCode: result.exitCode,
      windowValid: result.windowValid,
      errors: result.errors,
      warnings: result.warnings,
      outerMetaVerification: result.outerMetaVerification,
      outerMetaConsistency: result.outerMetaConsistency,
    };
    stderr.write(`error: M2 formal window refused at stage=${result.stage} (${result.errors.length} issue(s)); no output emitted\n`);
    stderr.write(`${JSON.stringify(refusal, null, 2)}\n`);
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
  }

  const summaryJson = `${JSON.stringify(result, null, 2)}\n`;
  let verdictText = null;
  if (verdictTarget !== null) {
    if (result.verdict === null || result.verdict === undefined) {
      stderr.write('error: --verdict-out requested but no verdict was produced; no output emitted\n');
      return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    }
    verdictText = args.verdictFormat === 'markdown'
      ? renderM2FormalVerdictMarkdown(result.verdict)
      : `${JSON.stringify(result.verdict, null, 2)}\n`;
  }

  const contentByLabel = { '--out': summaryJson, '--verdict-out': verdictText };
  const fileOutputs = fileOutputsPlan.map((item) => ({
    resolvedPath: item.resolvedPath,
    content: contentByLabel[item.label],
  }));
  const stdoutChunks = [];
  if (outTarget === '-') stdoutChunks.push(summaryJson);
  if (verdictTarget === '-') stdoutChunks.push(verdictText);

  try {
    writeOutputFiles(fileOutputs);
    for (const chunk of stdoutChunks) stdout.write(chunk);
  } catch (error) {
    stderr.write(`error: cannot write output: ${error.message}\n`);
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
  }

  if (result.dryRun) {
    stderr.write(`plan: dryRun=true mode=${result.plan.mode} ready=${result.plan.ready} driversReady=${result.plan.drivers.ready} phases=${result.plan.phases.length} lockSteps=${result.plan.lockProtocol.steps.length}\n`);
    return M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS;
  }
  const verdict = result.verdict;
  const rejected = verdict && Array.isArray(verdict.rejectedReasons)
    ? verdict.rejectedReasons.map((reason) => (reason && reason.code !== undefined ? reason.code : 'unknown')).join(',') || 'none'
    : 'none';
  const gates = verdict && verdict.summary
    ? `${verdict.summary.passedCount}/${verdict.summary.totalCount}`
    : '0/0';
  stderr.write(`window: windowValid=${result.windowValid === true} formalPass=${result.formalPass === true} gates=${gates} rejected=${rejected}\n`);
  return result.exitCode;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  runCli(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`error: ${safeErrorMessage(error)}\n`);
      process.exitCode = M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR;
    },
  );
}
