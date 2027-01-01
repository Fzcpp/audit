#!/usr/bin/env node
// M388: M1 formal single-window end-to-end runner (audit-m1-formal-window-run/1).
//
// Why this module exists (M382/M380/M373/M369 + M378 lock protocol driver):
//   M378 (tools/harness/formal-window-lock-driver.mjs) owns the clean-window
//   lock protocol (preLock probe -> drain -> atomic wx lock -> post-lock
//   recheck -> preWindow probe -> runInWindow -> postWindow probe -> host load
//   -> postChromeCount -> ownership rename release -> 27-field outerMeta).
//   M369 (tools/m1/formal-window-orchestrator.mjs) owns the 12-phase M1
//   orchestration (pre-lock-prep + 7 in-window arms + outer-meta verification
//   + M347 bundle assembly + M1 producer + M1 evaluator) but has no lock
//   handling and reads the final outerMeta in its `outer-meta` phase.
//   M388 is the single entry that chains them into ONE M1 formal window:
//
//     1. pre-lock-prep (OUTSIDE the lock, docs/06 §4.2 step 1):
//        invoke the M369 prepareWindow driver once and snapshot its output
//        (the formal env manifest + environment/evidenceLayers/disclosure).
//     2. lock protocol via M378 runFormalWindowLockDriver:
//          preLock probe -> strict drain -> atomic chrome.lock (wx) ->
//          post-lock recheck -> preWindow probe ->
//          runInWindow(ctx): run the seven M369 in-window arm drivers
//            (coldMount / hudL1 / box / vsChrome / irVsOld / glDraw / scroll)
//            in locked order, each with the M369 driver context shape
//            { windowId, phaseId, inWindow: true, timeoutMs } frozen, race the
//            lock ctx.signal abort and a per-phase timeout, snapshot every
//            arm output strictly (never coerce invalid output), then collect
//            the caller's windowOutcome fields (exitCode, pageErrorsTotal,
//            contextsOpenAtEnd, openContextsAfterClose, contextLeakMax,
//            contextTrackingValid, functionalPass, sampleCounts, loadSamples,
//            browserRootPid). A function windowOutcome receives
//            (lockCtx, { windowId, armOrder, artifacts }) where artifacts maps
//            coldMount / hudL1 / boxArm / vsChromeArm / irVsOldArm / glDraw /
//            scroll and lockCtx exposes signal + addLoadSample. Missing fields
//            stay absent (M378 keeps them null; scriptExitCode is never
//            invented as 0 — fail-closed). The in-window task responds to
//            ctx.signal: an abort stops scheduling later arms and rejects the
//            task so M378 records the failure.
//          -> postWindow probe -> host load -> postChromeCount -> release the
//             lock by ownership rename (always, including failure/timeout)
//             -> finalize the 27-field outerMeta with computeWindowValid AND
//             evaluateCleanWindow dual recomputation.
//     3. read outerMeta and verify it independently with M369
//        verifyM1WindowOuterMeta (fail-closed: never trust a lock driver's
//        self-declared ok/windowValid). Require the lock's own rename release
//        evidence when the lock was created by this wrapper.
//     4. only when the window is valid and verified: run the real M369
//        runM1FormalWindow (all 12 phases) with replay drivers that return the
//        captured pre-lock-prep + in-window arm snapshots and the lock's real
//        outerMeta as readOuterMeta. M369 re-validates every artifact, runs
//        verifyM1WindowOuterMeta again, assembles the bundle through M347,
//        produces the report through M1 producer and independently adjudicates
//        it through M1 evaluator (producer verdict cross-check), and the
//        runner cross-checks that the report outerMeta matches the lock
//        outerMeta byte-for-byte (canonical JSON).
//     5. summarize windowValid / outerMeta / outerMetaVerification /
//        bundle / report / verdict or return a structured fail-closed
//        rejection. Each measurement arm and prepareWindow driver is invoked
//        exactly once; no value is fabricated and missing windowOutcome
//        fields stay null so an incomplete window fails closed.
//
// Why M369 is invoked after M378 returns (not inside runInWindow):
//   M369's `outer-meta` phase requires the FINAL outerMeta, and M378 only
//   finalizes that outerMeta after the postWindow probe, host load,
//   postChromeCount tail and ownership release. Running M369 inside
//   runInWindow would have to guess/invent outerMeta before it exists (or
//   freeze a provisional window claim). This module follows M378's documented
//   integration note instead: run the orchestrator's IN-WINDOW measurement
//   drivers inside runInWindow while the lock is held, then hand the lock's
//   final outerMeta to the orchestrator's readOuterMeta /
//   verifyM1WindowOuterMeta after release. M369's 12 phases still all run on
//   the real captured artifacts + real outerMeta; phases 0-7 are replay
//   validations (never re-measurement) and phases 8-11 are the real
//   verification/assembly/producer/evaluator chain.
//
// What this module is / is not
// ----------------------------
//   - Pure Node, no browser, no Playwright, no child_process. All I/O, probe,
//     clock, timer and driver functions are injectable through options; the
//     default lock driver is the real M378 runFormalWindowLockDriver.
//   - Never resolves a default `.team/` path: run mode REQUIRES explicit
//     teamDir or lockPath + slotsDir, probeChrome and a frozen probeBaseline.
//   - Never writes files from the library entry. The CLI writes only when
//     output flags are given; any output path containing a `reports` segment
//     (or under audit/reports) is refused unless `--allow-reports-write` is
//     passed explicitly (case-insensitive path guard).
//   - Hard-gate thresholds stay locked: threshold / window-policy option keys
//     are rejected; M378/clean-window clamps remain tighten-only.
//   - Exit codes: 0 = dry-run plan valid, or window valid + 12 phases passed +
//     formalPass=true; 1 = executed run failed closed (drain/lock conflict/
//     in-window failure/timeout/outerMeta invalid/orchestrator failure) or the
//     evaluator rejected the report; 2 = usage/config/preflight error or
//     refused reports write (nothing touched).
//   - Readiness vs final verdict: `ok` means the window was valid, outerMeta
//     verified and all 12 orchestration phases completed; the hard-gate
//     ruling lives in `formalPass` / `verdict.formalPass` (an honest REJECT
//     still completes with ok=true, formalPass=false, exitCode=1).
//
// Entry points:
//   buildM1FormalWindowRunPlan(options)  deterministic dry-run plan; never
//                                        invokes a driver/probe/fs/clock
//   runM1FormalWindowRunner(options)     defaults to dry-run; dryRun:false
//                                        executes the full window
//   runCli(argv, io)                     CLI entry (exit 0/1/2)
//
// M443: engine-level zero-template boot prewarm (docs/06 §2.4.3 / ADR-025):
//   - options.bootPrewarm accepts an explicit 分项 object or a provider
//     function (called in pre-lock-prep, OUTSIDE the lock; dry-run never
//     invokes it); prepareWindow disclosure.bootPrewarm / raw driverDeps
//     prepare.disclosure.bootPrewarm are also accepted as the drivers/env
//     channel. Missing or invalid items fail closed (never fabricated as 0).
//   - every measured disclosure requires the five M430-aligned timing items
//     (moduleLoadMs / wasmLayoutMs / wasmFontMs / kernelEmptyStepMs /
//     webglShaderMs), bootPrewarmMs, negative verification
//     (templateLevelWarmupPoints=0, wasmInstantiateCallsDuringMountIR=0,
//     templateDataTouched=false, templatesCompiled=0, glyphAtlasBuilt=false)
//     and boundary flags (includedIn20msGate=false, countedInColdMountSyncMs=
//     false, completedBeforeFirstMount=true).
//   - runM1KernelCompileWarmup is the allowed engine-level zero-template
//     kernel compile warmup hook: empty descriptor mountTree('__boot_prewarm__',
//     { viewport }) -> status 0 / boxCount 1 (ABI v2 synthetic probe) / internedStyleCount 1 / dispose.
//   - the disclosure is exposed as plan.bootPrewarm (dry-run + executed, runtime
//     provider updated), report.disclosure.bootPrewarm on executed success, and
//     the M421 launch envelope top-level bootPrewarmMs /
//     templateLevelWarmupPoints / wasmInstantiateCallsDuringMountIR. The M388
//     result top-level key list and the 27-field outerMeta strict snapshot stay
//     unchanged (M402/M397 pin them).
//
// Output: deeply frozen structured result. Rejections carry structured errors
// ({ source, stage, code, path?, phase?, driver?, message, details? }).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
  FORMAL_WINDOW_LOCK_DRIVER_TOOL,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
  runFormalWindowLockDriver,
} from '../harness/formal-window-lock-driver.mjs';
import {
  M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M1_WINDOW_DEFAULT_WINDOW_ID,
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
  M1_WINDOW_IN_WINDOW_PHASE_IDS,
  M1_WINDOW_ORCHESTRATOR_KIND,
  M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M1_WINDOW_PHASE_IDS,
  buildM1WindowPlan,
  runM1FormalWindow,
  verifyM1WindowOuterMeta,
} from './formal-window-orchestrator.mjs';
import { createM1FormalWindowDrivers } from './formal-window-drivers.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from './formal-gate-schema.mjs';
import { createV2KernelWarmupSession } from './v2-kernel-warmup-session.mjs';

const AUDIT_STATUS_OK = 0;

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));

export const M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION = 'audit-m1-formal-window-run/1';
export const M1_FORMAL_WINDOW_RUN_KIND = 'audit-m1-formal-window-run';
export const M1_FORMAL_WINDOW_RUN_TOOL = 'audit-m1-formal-window-run';

export const M1_FORMAL_WINDOW_RUN_EXIT_CODES = Object.freeze({
  PASS: 0,
  FAIL: 1,
  USAGE_ERROR: 2,
});

export const M1_FORMAL_WINDOW_RUN_DEFAULTS = Object.freeze({
  dryRun: true,
  windowId: M1_WINDOW_DEFAULT_WINDOW_ID,
  phaseTimeoutMs: M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  allowReportsWrite: false,
});

export const M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS = Object.freeze(['readOuterMeta']);
export const M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS = Object.freeze(
  M1_WINDOW_DRIVER_NAMES.filter((name) => name !== 'readOuterMeta'),
);
export const M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS = Object.freeze(
  M1_WINDOW_DRIVER_NAMES.filter((name) => name !== 'prepareWindow' && name !== 'readOuterMeta'),
);

export const M1_FORMAL_WINDOW_RUN_LOCK_STEPS = Object.freeze([
  'preLock-probe',
  'drain',
  'atomic-lock(wx)',
  'post-lock-recheck',
  'preWindow-probe',
  'runInWindow(m1-window-arms)',
  'postWindow-probe',
  'host-load-aggregate',
  'postChromeCount-wait',
  'release-lock-by-ownership-rename',
  'outerMeta-finalize(27-fields+dual-recompute)',
]);

const ALLOWED_OPTION_KEYS = Object.freeze([
  'dryRun', 'windowId', 'phaseTimeoutMs', 'generatedAt',
  'drivers', 'driverDeps',
  'teamDir', 'lockPath', 'slotsDir',
  'lock', 'windowOutcome', 'lockDriver', 'bootPrewarm',
]);

const FORBIDDEN_OPTION_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'outerMeta',
  'outerMetaPath', 'bundle', 'report', 'verdict', 'approvals', 'windowValid', 'exclusiveWindow',
]);

const LOCK_PATH_KEYS = Object.freeze(['teamDir', 'lockPath', 'slotsDir']);

const ALLOWED_LOCK_OPTION_KEYS = Object.freeze([
  'teamDir', 'lockPath', 'slotsDir',
  'fs', 'probeChrome', 'listSlots', 'runProbes', 'runOuterProbe', 'runHostLoad',
  'now', 'sleep', 'setTimeout', 'clearTimeout',
  'token', 'pid', 'owner', 'task', 'quiet',
  'probeBaseline', 'baselineProbe', 'baselineThroughput', 'probeAggregate',
  'inWindowTimeoutMs', 'runInWindowTimeoutMs',
  'preLockProbeMaxDeviation', 'windowProbeMaxDeviation', 'prePostDriftThreshold', 'loadMaxPct',
  'drainPollMs', 'pollIntervalMs', 'drainMaxMs', 'maxWaitMs',
  'drainConsecutiveClean', 'drainMinCleanIntervalMs', 'drainMaxRounds',
  'healthPollMs', 'postChromeWaitMs', 'postChromePollMs',
  'loadSamples', 'rootPid', 'onDrainSample',
]);

const FORBIDDEN_LOCK_OPTION_KEYS = Object.freeze([
  'runInWindow', 'windowId',
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'windowValid', 'exclusiveWindow', 'outerMeta', 'outerMetaPath', 'outerMetaReadFile',
  'bundle', 'report', 'verdict',
]);

const PROBE_AGGREGATE_MODES = new Set(['median', 'mean', 'min', 'max', 'first', 'single']);
const FS_REQUIRED_METHODS = Object.freeze(['existsSync', 'readFileSync', 'openSync', 'closeSync', 'renameSync', 'readdirSync']);
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;

// ---------------------------------------------------------------------------
// Small pure helpers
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

function cloneJsonValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    const out = JSON.stringify(value);
    return out === undefined ? 'undefined' : out;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// ---------------------------------------------------------------------------
// M443: engine-level zero-template boot prewarm (docs/06 §2.4.3 / ADR-025)
//
// bootPrewarmMs 分项披露（与 M430 wx-engine-boot 对齐命名）：
//   moduleLoadMs / wasmLayoutMs / wasmFontMs / kernelEmptyStepMs(+ webglShaderMs)
// 每项与 bootPrewarmMs 都必须实测为有限非负数值；缺项/非法/错类型 fail-closed，
// 绝不补 0。负向核验字段 templateLevelWarmupPoints=0 与
// wasmInstantiateCallsDuringMountIR=0 必须是实测 0；模板/组件级预热与把 boot
// 时长混入 ≤20ms 冷挂载门一律拒绝（includedIn20msGate 必须显式为 false）。
// 仅允许引擎级零模板内核编译预热：runM1KernelCompileWarmup 用空 descriptor
// { viewport } 调 mountTree('__boot_prewarm__')（ABI v2 用 1 个合成探针节点），
// 不接触任何模板/IR/被测数据。
// ---------------------------------------------------------------------------

export const M1_BOOT_PREWARM_SCHEMA_VERSION = 'audit-m1-boot-prewarm-disclosure/1';
export const M1_BOOT_PREWARM_KIND = 'audit-m1-boot-prewarm-disclosure';
export const M1_BOOT_PREWARM_TOOL = 'audit-m1-boot-prewarm';
export const M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION = 'audit-m1-boot-prewarm-kernel-warmup/1';
export const M1_BOOT_PREWARM_KERNEL_WARMUP_KIND = 'audit-m1-boot-prewarm-kernel-warmup';
export const M1_BOOT_PREWARM_KERNEL_WARMUP_TOOL = 'audit-m1-boot-prewarm-kernel-warmup';
export const M1_BOOT_PREWARM_TREE_KEY = '__boot_prewarm__';
export const M1_BOOT_PREWARM_VIEWPORT = Object.freeze({ width: 390, height: 844, dpr: 2 });
export const M1_BOOT_PREWARM_PROBE_NODE_COUNT = 1;
export const M1_BOOT_PREWARM_PROBE_BOX_COUNT = 1;

export const M1_BOOT_PREWARM_ITEMS = Object.freeze([
  Object.freeze({
    id: 'module-load',
    msKey: 'moduleLoadMs',
    category: 'module',
    label: 'ES module graph load/parse/evaluate + engine asset byte fetch (M430 moduleLoadMs)',
  }),
  Object.freeze({
    id: 'wasm-layout',
    msKey: 'wasmLayoutMs',
    category: 'wasm',
    label: 'unified core audit_core.wasm compile/instantiate (M430 wasmLayoutMs)',
  }),
  Object.freeze({
    id: 'wasm-font',
    msKey: 'wasmFontMs',
    category: 'font',
    label: 'audit_core.wasm fs_* font-shaper namespace compile/instantiate + FontShaper/fonts open/parse (M430 wasmFontMs)',
  }),
  Object.freeze({
    id: 'kernel-compile-warmup',
    msKey: 'kernelEmptyStepMs',
    category: 'kernel',
    label: 'engine-level zero-template kernel Liftoff compile warmup: empty descriptor mountTree("__boot_prewarm__", { viewport }) (M430 kernelEmptyStepMs)',
  }),
  Object.freeze({
    id: 'webgl-shader',
    msKey: 'webglShaderMs',
    category: 'webgl',
    label: 'WebGL2 context creation + vertex/fragment shader compile + program link',
  }),
]);
export const M1_BOOT_PREWARM_TIMING_KEYS = Object.freeze(M1_BOOT_PREWARM_ITEMS.map((item) => item.msKey));
export const M1_BOOT_PREWARM_NEGATIVE_KEYS = Object.freeze([
  'templateLevelWarmupPoints',
  'wasmInstantiateCallsDuringMountIR',
  'templateDataTouched',
  'templatesCompiled',
  'glyphAtlasBuilt',
]);
export const M1_BOOT_PREWARM_BOUNDARY = Object.freeze({
  scope: 'engine-level-zero-template-boot-prewarm',
  templateDataTouched: false,
  templatesCompiled: 0,
  templateLayoutPerformed: false,
  templateDrawPerformed: false,
  glyphAtlasBuilt: false,
  includedIn20msGate: false,
  countedInColdMountSyncMs: false,
  completedBeforeFirstMount: true,
});
export const M1_BOOT_PREWARM_ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'M1_BOOT_PREWARM_INVALID_INPUT',
  MISSING_ITEM: 'M1_BOOT_PREWARM_MISSING_ITEM',
  INVALID_ITEM: 'M1_BOOT_PREWARM_INVALID_ITEM',
  TEMPLATE_LEVEL_WARMUP_FORBIDDEN: 'M1_BOOT_PREWARM_TEMPLATE_LEVEL_WARMUP_FORBIDDEN',
  TEMPLATE_DATA_TOUCHED: 'M1_BOOT_PREWARM_TEMPLATE_DATA_TOUCHED',
  WASM_INSTANTIATE_DURING_MOUNT_IR: 'M1_BOOT_PREWARM_WASM_INSTANTIATE_DURING_MOUNT_IR',
  GATE_INCLUSION_FORBIDDEN: 'M1_BOOT_PREWARM_GATE_INCLUSION_FORBIDDEN',
  CLOCK_INVALID: 'M1_BOOT_PREWARM_CLOCK_INVALID',
  KERNEL_WARMUP_FAILED: 'M1_BOOT_PREWARM_KERNEL_WARMUP_FAILED',
});

const M1_BOOT_PREWARM_WARMUP_ALLOWED_KEYS = Object.freeze([
  'layoutExports', 'layoutInstance', 'layoutBytes', 'imports',
  'createKernelSession', 'kernelSessionOptions', 'viewport', 'treeKey', 'clock',
]);

const KERNEL_TEMPLATE_TOUCH_COUNTER_KEYS = Object.freeze([
  'templateTouches', 'templateTouchCount', 'templateDataTouches', 'templateDataTouchCount',
  'templatesCompiled', 'templateCompiledCount', 'templateLayoutCount', 'templateLayouts',
  'templateDrawCount', 'templateDraws', 'templateDescents', 'templateNodesVisited',
  'glyphAtlasBuilds', 'glyphAtlasBuildCount',
]);

function roundBootMs(value) {
  return Math.round(value * 1e6) / 1e6;
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function ownOn(obj, key) {
  if (obj === null || typeof obj !== 'object') return { present: false, value: undefined };
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return { present: false, value: undefined };
    return { present: true, value: obj[key] };
  } catch (error) {
    return { present: true, unreadable: true, error: safeErrorMessage(error) };
  }
}

function bootPrewarmUnmeasured(source, extra = {}) {
  const timingsMs = {};
  for (const key of M1_BOOT_PREWARM_TIMING_KEYS) timingsMs[key] = null;
  return deepFreeze({
    schemaVersion: M1_BOOT_PREWARM_SCHEMA_VERSION,
    kind: M1_BOOT_PREWARM_KIND,
    tool: M1_BOOT_PREWARM_TOOL,
    ok: true,
    status: 'unmeasured',
    measured: false,
    verified: false,
    source: typeof source === 'string' && source.length > 0 ? source : 'none',
    providerPending: extra.pending === true,
    includedIn20msGate: false,
    excludedFrom20msGate: true,
    countedInColdMountSyncMs: false,
    bootPrewarmMs: null,
    timingsMs,
    items: M1_BOOT_PREWARM_ITEMS.map((item) => ({ ...item, ms: null })),
    negativeVerification: {
      templateLevelWarmupPoints: null,
      wasmInstantiateCallsDuringMountIR: null,
      templateDataTouched: null,
      templatesCompiled: null,
      glyphAtlasBuilt: null,
      templateLayoutPerformed: null,
      templateDrawPerformed: null,
      verified: false,
    },
    boundary: {
      ...M1_BOOT_PREWARM_BOUNDARY,
      templateDataTouched: null,
      templatesCompiled: null,
      templateLayoutPerformed: null,
      templateDrawPerformed: null,
      glyphAtlasBuilt: null,
      completedBeforeFirstMount: null,
    },
    clock: null,
    missing: [...M1_BOOT_PREWARM_TIMING_KEYS, 'bootPrewarmMs', ...M1_BOOT_PREWARM_NEGATIVE_KEYS],
    errors: [],
    warnings: [],
  });
}

function buildBootPrewarmInvalid(source, errors) {
  const timingsMs = {};
  for (const key of M1_BOOT_PREWARM_TIMING_KEYS) timingsMs[key] = null;
  return deepFreeze({
    schemaVersion: M1_BOOT_PREWARM_SCHEMA_VERSION,
    kind: M1_BOOT_PREWARM_KIND,
    tool: M1_BOOT_PREWARM_TOOL,
    ok: false,
    status: 'invalid',
    measured: false,
    verified: false,
    source: typeof source === 'string' && source.length > 0 ? source : 'none',
    providerPending: false,
    includedIn20msGate: false,
    excludedFrom20msGate: true,
    countedInColdMountSyncMs: false,
    bootPrewarmMs: null,
    timingsMs,
    items: M1_BOOT_PREWARM_ITEMS.map((item) => ({ ...item, ms: null })),
    negativeVerification: {
      templateLevelWarmupPoints: null,
      wasmInstantiateCallsDuringMountIR: null,
      templateDataTouched: null,
      templatesCompiled: null,
      glyphAtlasBuilt: null,
      templateLayoutPerformed: null,
      templateDrawPerformed: null,
      verified: false,
    },
    boundary: {
      ...M1_BOOT_PREWARM_BOUNDARY,
      templateDataTouched: null,
      templatesCompiled: null,
      templateLayoutPerformed: null,
      templateDrawPerformed: null,
      glyphAtlasBuilt: null,
      completedBeforeFirstMount: null,
    },
    clock: null,
    missing: [],
    errors: errors.map((e) => ({ ...e })),
    warnings: [],
  });
}

/**
 * Validate/normalize an engine-level boot prewarm provider result into a
 * fail-closed disclosure. Missing or mistyped items are errors; values are
 * never coerced or fabricated as 0. undefined/null => explicit unmeasured.
 *
 * @param {object|undefined|null} input provider result (flat or M430-shaped)
 * @param {{ source?: string, pending?: boolean }} [options]
 * @returns {object} deeply frozen disclosure
 */
export function buildM1BootPrewarmDisclosure(input, options = {}) {
  const source = isPlainObject(options) && typeof options.source === 'string' && options.source.length > 0
    ? options.source
    : 'option';
  const pending = isPlainObject(options) && options.pending === true;
  if (input === undefined || input === null) {
    if (isPlainObject(options) && options.failed === true) {
      const reason = typeof options.message === 'string' && options.message.length > 0 ? options.message : 'boot prewarm provider failed';
      return buildBootPrewarmInvalid(source, [{
        code: M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED,
        path: 'bootPrewarm',
        message: reason,
      }]);
    }
    return bootPrewarmUnmeasured(source, { pending });
  }
  const errors = [];
  const push = (code, errorPath, message) => errors.push({ code, path: errorPath, message });
  if (!isPlainObject(input)) {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, '$', `bootPrewarm 分项必须为普通对象（收到 ${describe(input)}）`);
    return buildBootPrewarmInvalid(source, errors);
  }
  const timingsField = ownOn(input, 'timingsMs');
  const timingsObj = timingsField.present && !timingsField.unreadable && isPlainObject(timingsField.value)
    ? timingsField.value
    : null;
  if (timingsField.present && !timingsField.unreadable && timingsField.value !== undefined && timingsField.value !== null && !isPlainObject(timingsField.value)) {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'timingsMs', `bootPrewarm.timingsMs 必须为普通对象（收到 ${describe(timingsField.value)}）`);
  }
  const negField = ownOn(input, 'negativeVerification');
  const negObj = negField.present && !negField.unreadable && isPlainObject(negField.value) ? negField.value : null;
  const boundaryField = ownOn(input, 'boundary');
  const boundaryObj = boundaryField.present && !boundaryField.unreadable && isPlainObject(boundaryField.value) ? boundaryField.value : null;

  const readNestedOrFlat = (key) => {
    for (const container of [negObj, boundaryObj, input]) {
      if (container === null) continue;
      const field = ownOn(container, key);
      if (field.present) return field;
    }
    return { present: false, value: undefined };
  };

  const timingsMs = {};
  for (const item of M1_BOOT_PREWARM_ITEMS) {
    let field = ownOn(input, item.msKey);
    if (!field.present && timingsObj !== null) field = ownOn(timingsObj, item.msKey);
    if (!field.present) {
      push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, `timingsMs.${item.msKey}`, `缺少 boot 预热门项 ${item.msKey}（缺项 fail-closed，不得伪造成 0）`);
      timingsMs[item.msKey] = null;
    } else if (field.unreadable || !isFiniteNonNegative(field.value)) {
      push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, `timingsMs.${item.msKey}`, `${item.msKey} 必须为有限非负数值（收到 ${describe(field.value)}）`);
      timingsMs[item.msKey] = null;
    } else {
      timingsMs[item.msKey] = roundBootMs(field.value);
    }
  }
  const bootField = ownOn(input, 'bootPrewarmMs');
  let bootPrewarmMs = null;
  if (!bootField.present) {
    push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'bootPrewarmMs', '缺少 bootPrewarmMs（缺项 fail-closed，不得伪造成 0）');
  } else if (bootField.unreadable || !isFiniteNonNegative(bootField.value)) {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'bootPrewarmMs', `bootPrewarmMs 必须为有限非负数值（收到 ${describe(bootField.value)}）`);
  } else {
    bootPrewarmMs = roundBootMs(bootField.value);
  }

  const neg = {};
  const templatePoints = readNestedOrFlat('templateLevelWarmupPoints');
  if (!templatePoints.present) {
    push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'templateLevelWarmupPoints', '缺少负向核验字段 templateLevelWarmupPoints（缺项 fail-closed）');
    neg.templateLevelWarmupPoints = null;
  } else if (templatePoints.unreadable || !isNonNegativeInteger(templatePoints.value)) {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'templateLevelWarmupPoints', `templateLevelWarmupPoints 必须为非负整数（收到 ${describe(templatePoints.value)}）`);
    neg.templateLevelWarmupPoints = null;
  } else if (templatePoints.value !== 0) {
    push(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_LEVEL_WARMUP_FORBIDDEN, 'templateLevelWarmupPoints', `templateLevelWarmupPoints 必须为 0（模板/组件级预热一律禁止，收到 ${templatePoints.value}）`);
    neg.templateLevelWarmupPoints = null;
  } else {
    neg.templateLevelWarmupPoints = 0;
  }
  const wasmCalls = readNestedOrFlat('wasmInstantiateCallsDuringMountIR');
  if (!wasmCalls.present) {
    push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'wasmInstantiateCallsDuringMountIR', '缺少负向核验字段 wasmInstantiateCallsDuringMountIR（缺项 fail-closed）');
    neg.wasmInstantiateCallsDuringMountIR = null;
  } else if (wasmCalls.unreadable || !isNonNegativeInteger(wasmCalls.value)) {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'wasmInstantiateCallsDuringMountIR', `wasmInstantiateCallsDuringMountIR 必须为非负整数（收到 ${describe(wasmCalls.value)}）`);
    neg.wasmInstantiateCallsDuringMountIR = null;
  } else if (wasmCalls.value !== 0) {
    push(M1_BOOT_PREWARM_ERROR_CODES.WASM_INSTANTIATE_DURING_MOUNT_IR, 'wasmInstantiateCallsDuringMountIR', `wasmInstantiateCallsDuringMountIR 必须为 0（mountIR 计时内不得实例化 wasm，收到 ${wasmCalls.value}）`);
    neg.wasmInstantiateCallsDuringMountIR = null;
  } else {
    neg.wasmInstantiateCallsDuringMountIR = 0;
  }
  const touched = readNestedOrFlat('templateDataTouched');
  if (!touched.present) {
    push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'templateDataTouched', '缺少负向核验字段 templateDataTouched（缺项 fail-closed）');
    neg.templateDataTouched = null;
  } else if (touched.unreadable || typeof touched.value !== 'boolean') {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'templateDataTouched', `templateDataTouched 必须为布尔值（收到 ${describe(touched.value)}）`);
    neg.templateDataTouched = null;
  } else if (touched.value !== false) {
    push(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'templateDataTouched', 'boot 预热不得触碰任何模板/IR/被测数据（templateDataTouched 必须为 false）');
    neg.templateDataTouched = null;
  } else {
    neg.templateDataTouched = false;
  }
  const templatesCompiled = readNestedOrFlat('templatesCompiled');
  if (!templatesCompiled.present) {
    push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'templatesCompiled', '缺少负向核验字段 templatesCompiled（缺项 fail-closed）');
    neg.templatesCompiled = null;
  } else if (templatesCompiled.unreadable || !isNonNegativeInteger(templatesCompiled.value)) {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'templatesCompiled', `templatesCompiled 必须为非负整数（收到 ${describe(templatesCompiled.value)}）`);
    neg.templatesCompiled = null;
  } else if (templatesCompiled.value !== 0) {
    push(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'templatesCompiled', `boot 预热不得编译任何模板（templatesCompiled 必须为 0，收到 ${templatesCompiled.value}）`);
    neg.templatesCompiled = null;
  } else {
    neg.templatesCompiled = 0;
  }
  const glyphAtlas = readNestedOrFlat('glyphAtlasBuilt');
  if (!glyphAtlas.present) {
    push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, 'glyphAtlasBuilt', '缺少负向核验字段 glyphAtlasBuilt（缺项 fail-closed）');
    neg.glyphAtlasBuilt = null;
  } else if (glyphAtlas.unreadable || typeof glyphAtlas.value !== 'boolean') {
    push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, 'glyphAtlasBuilt', `glyphAtlasBuilt 必须为布尔值（收到 ${describe(glyphAtlas.value)}）`);
    neg.glyphAtlasBuilt = null;
  } else if (glyphAtlas.value !== false) {
    push(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'glyphAtlasBuilt', 'glyph atlas 必须在首次计时 mountIR 内构建，boot 不得构建（glyphAtlasBuilt 必须为 false）');
    neg.glyphAtlasBuilt = null;
  } else {
    neg.glyphAtlasBuilt = false;
  }
  for (const optionalKey of ['templateLayoutPerformed', 'templateDrawPerformed']) {
    const field = readNestedOrFlat(optionalKey);
    if (!field.present) {
      neg[optionalKey] = false;
    } else if (field.unreadable || typeof field.value !== 'boolean') {
      push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, optionalKey, `${optionalKey} 必须为布尔值（收到 ${describe(field.value)}）`);
      neg[optionalKey] = null;
    } else if (field.value !== false) {
      push(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, optionalKey, `boot 不得执行模板布局/绘制（${optionalKey} 必须为 false）`);
      neg[optionalKey] = null;
    } else {
      neg[optionalKey] = false;
    }
  }
  const gateFlags = {};
  for (const [key, expected] of [['includedIn20msGate', false], ['countedInColdMountSyncMs', false], ['completedBeforeFirstMount', true]]) {
    const field = readNestedOrFlat(key);
    if (!field.present) {
      push(M1_BOOT_PREWARM_ERROR_CODES.MISSING_ITEM, key, `缺少 boot 预热门边界字段 ${key}（缺项 fail-closed）`);
      gateFlags[key] = null;
    } else if (field.unreadable || typeof field.value !== 'boolean') {
      push(M1_BOOT_PREWARM_ERROR_CODES.INVALID_ITEM, key, `${key} 必须为布尔值（收到 ${describe(field.value)}）`);
      gateFlags[key] = null;
    } else if (field.value !== expected) {
      push(M1_BOOT_PREWARM_ERROR_CODES.GATE_INCLUSION_FORBIDDEN, key, `bootPrewarmMs 分项边界非法：${key} 必须为 ${expected}（收到 ${field.value}；boot 预热不计入 ≤20ms 冷挂载门，且必须早于首次挂载完成）`);
      gateFlags[key] = null;
    } else {
      gateFlags[key] = expected;
    }
  }
  if (errors.length > 0) return buildBootPrewarmInvalid(source, errors);

  const clockField = ownOn(input, 'clock');
  const clock = clockField.present && typeof clockField.value === 'string' && clockField.value.length > 0 ? clockField.value : null;
  const boundary = {
    scope: M1_BOOT_PREWARM_BOUNDARY.scope,
    templateDataTouched: false,
    templatesCompiled: 0,
    templateLayoutPerformed: neg.templateLayoutPerformed,
    templateDrawPerformed: neg.templateDrawPerformed,
    glyphAtlasBuilt: false,
    includedIn20msGate: false,
    countedInColdMountSyncMs: false,
    completedBeforeFirstMount: true,
  };
  return deepFreeze({
    schemaVersion: M1_BOOT_PREWARM_SCHEMA_VERSION,
    kind: M1_BOOT_PREWARM_KIND,
    tool: M1_BOOT_PREWARM_TOOL,
    ok: true,
    status: 'verified',
    measured: true,
    verified: true,
    source,
    providerPending: false,
    includedIn20msGate: false,
    excludedFrom20msGate: true,
    countedInColdMountSyncMs: false,
    bootPrewarmMs,
    timingsMs,
    items: M1_BOOT_PREWARM_ITEMS.map((item) => ({ ...item, ms: timingsMs[item.msKey] })),
    negativeVerification: { ...neg, verified: true },
    boundary,
    clock,
    missing: [],
    errors: [],
    warnings: [],
  });
}

/**
 * Zero-template descriptor predicate for the engine-level kernel compile
 * warmup: only { viewport: { width, height, dpr } } is allowed. Any template/
 * IR/component key (nodes/templates/components/ir/...) is rejected.
 *
 * @param {object} descriptor
 * @returns {Array<{code: string, path: string, message: string}>}
 */
export function validateM1BootPrewarmDescriptor(descriptor) {
  const errors = [];
  if (!isPlainObject(descriptor)) {
    errors.push({ code: M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, path: 'descriptor', message: `零模板预热门 descriptor 必须为普通对象（收到 ${describe(descriptor)}）` });
    return errors;
  }
  const keys = Object.keys(descriptor);
  for (const key of keys) {
    if (key !== 'viewport') {
      errors.push({
        code: M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED,
        path: `descriptor.${key}`,
        message: `零模板内核编译预热 descriptor 只允许 viewport（禁止 ${key} 等模板/IR/组件数据）`,
      });
    }
  }
  const vpField = ownOn(descriptor, 'viewport');
  if (!vpField.present || vpField.unreadable || !isPlainObject(vpField.value)) {
    errors.push({ code: M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, path: 'descriptor.viewport', message: 'descriptor.viewport 必须为普通对象 { width, height, dpr }' });
    return errors;
  }
  const vp = vpField.value;
  for (const key of Object.keys(vp)) {
    if (!['width', 'height', 'dpr'].includes(key)) {
      errors.push({ code: M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, path: `descriptor.viewport.${key}`, message: `descriptor.viewport 只允许 width/height/dpr（收到 ${key}）` });
    }
  }
  for (const key of ['width', 'height', 'dpr']) {
    const field = ownOn(vp, key);
    if (!field.present || field.unreadable || typeof field.value !== 'number' || !Number.isFinite(field.value) || field.value <= 0) {
      errors.push({ code: M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, path: `descriptor.viewport.${key}`, message: `descriptor.viewport.${key} 必须为正有限数值（收到 ${describe(field.value)}）` });
    }
  }
  return errors;
}

function resolveBootWarmupClock(clockOption) {
  if (clockOption === undefined) {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
      return { now: () => performance.now(), source: 'performance' };
    }
    return { now: () => Date.now(), source: 'date' };
  }
  if (typeof clockOption === 'function') return { now: clockOption, source: 'injected' };
  if (isPlainObject(clockOption) && typeof clockOption.now === 'function') {
    const source = clockOption.source === undefined ? 'injected' : clockOption.source;
    if (typeof source !== 'string' || source.length === 0) return null;
    return { now: clockOption.now, source };
  }
  return null;
}

function readWarmupClockValue(clock) {
  let value;
  try {
    value = clock.now();
  } catch (error) {
    return { ok: false, message: `clock.now() threw: ${safeErrorMessage(error)}` };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, message: `clock.now() 必须返回有限数值（收到 ${describe(value)}）` };
  }
  return { ok: true, value };
}

function readKernelTemplateTouchCounters(session) {
  const out = {};
  const sources = [session];
  try {
    const stats = session && session.stats;
    if (stats && typeof stats === 'object') sources.push(stats);
  } catch {
    // stats getter threw: ignore (other evidence still guards)
  }
  for (const source of sources) {
    if (source === null || typeof source !== 'object') continue;
    for (const key of KERNEL_TEMPLATE_TOUCH_COUNTER_KEYS) {
      const field = ownOn(source, key);
      if (field.present && !field.unreadable && typeof field.value === 'number' && Number.isFinite(field.value) && field.value > 0) {
        out[key] = (out[key] || 0) + field.value;
      }
    }
  }
  return out;
}

function counterDeltaViolations(before, after, label) {
  const violations = [];
  for (const key of Object.keys(after)) {
    const delta = after[key] - (before[key] || 0);
    if (delta > 0) violations.push(`${label}.${key} 增加了 ${delta}（零模板预热不得触碰模板/字形数据）`);
  }
  return violations;
}

function bootWarmupFailure(code, stage, message, extra = {}) {
  return deepFreeze({
    schemaVersion: M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION,
    kind: M1_BOOT_PREWARM_KERNEL_WARMUP_KIND,
    tool: M1_BOOT_PREWARM_KERNEL_WARMUP_TOOL,
    ok: false,
    status: 'failed',
    error: {
      code,
      stage,
      message,
      ...(extra.causeCode ? { causeCode: extra.causeCode } : {}),
    },
    errors: [{ code, path: extra.path || '$', message }],
    treeKey: M1_BOOT_PREWARM_TREE_KEY,
    kernelEmptyStepMs: null,
    timingMs: null,
    clock: extra.clock || null,
    cleanup: extra.cleanup || null,
    templateTouches: null,
    negativeVerification: null,
    boundary: null,
  });
}

/**
 * Engine-level zero-template kernel compile warmup (docs/06 §2.4.3 / ADR-025).
 * Creates a kernel session and runs ONE empty-descriptor mountTree(
 * '__boot_prewarm__', { viewport }) -> status 0 / boxCount 1 (ABI v2 synthetic probe
 * node) / needsFull false / internedStyleCount 1 -> dispose true -> disposeAll; measures kernelEmptyStepMs
 * (session creation + empty mount + teardown only: on the layoutBytes path the
 * wasm compile/instantiate happens BEFORE the timing start, mirroring M430
 * kernelEmptyStepMs = afterKernel - afterFont, and is reported separately as
 * wasmInstantiateMs; it never enters the kernel bucket).
 * Never touches template/IR/measured data: descriptor is constructed internally
 * with viewport only (any template option/descriptor key is rejected before a
 * session is created), and any template-touch counter increase fails closed.
 *
 * @param {object} [options]
 * @returns {Promise<object>} deeply frozen result envelope (never throws)
 */
export async function runM1KernelCompileWarmup(options = {}) {
  if (!isPlainObject(options)) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', `runM1KernelCompileWarmup options 必须为普通对象（收到 ${describe(options)}）`);
  }
  for (const key of Object.keys(options)) {
    if (!M1_BOOT_PREWARM_WARMUP_ALLOWED_KEYS.includes(key)) {
      return bootWarmupFailure(
        M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT,
        'options',
        `未知选项 ${key}：引擎级零模板内核编译预热只接受 ${M1_BOOT_PREWARM_WARMUP_ALLOWED_KEYS.join(', ')}（禁止注入模板/IR/descriptor 数据）`,
        { path: `options.${key}` },
      );
    }
  }
  const treeKeyField = ownOn(options, 'treeKey');
  if (treeKeyField.present && treeKeyField.value !== M1_BOOT_PREWARM_TREE_KEY) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', `treeKey 只能为 ${JSON.stringify(M1_BOOT_PREWARM_TREE_KEY)}（收到 ${describe(treeKeyField.value)}）`, { path: 'treeKey' });
  }
  const clock = resolveBootWarmupClock(ownOn(options, 'clock').value);
  if (clock === null) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', 'clock 必须为函数或 { now(): number, source? } 对象', { path: 'clock' });
  }
  const vpField = ownOn(options, 'viewport');
  let viewport = { ...M1_BOOT_PREWARM_VIEWPORT };
  if (vpField.present && vpField.value !== undefined) {
    if (!isPlainObject(vpField.value)) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', 'viewport 必须为普通对象 { width, height, dpr }', { path: 'viewport' });
    }
    for (const key of Object.keys(vpField.value)) {
      if (!['width', 'height', 'dpr'].includes(key)) {
        return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', `viewport 只允许 width/height/dpr（收到 ${key}）`, { path: `viewport.${key}` });
      }
    }
    const next = {};
    for (const key of ['width', 'height', 'dpr']) {
      const f = ownOn(vpField.value, key);
      const value = f.present ? f.value : M1_BOOT_PREWARM_VIEWPORT[key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', `viewport.${key} 必须为正有限数值（收到 ${describe(value)}）`, { path: `viewport.${key}` });
      }
      next[key] = value;
    }
    viewport = next;
  }
  const sessionOptsField = ownOn(options, 'kernelSessionOptions');
  if (sessionOptsField.present && sessionOptsField.value !== undefined && !isPlainObject(sessionOptsField.value)) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', 'kernelSessionOptions 必须为普通对象', { path: 'kernelSessionOptions' });
  }
  const kernelSessionOptions = sessionOptsField.present && isPlainObject(sessionOptsField.value) ? { ...sessionOptsField.value } : {};
  const importsField = ownOn(options, 'imports');
  if (importsField.present && importsField.value !== undefined && !isPlainObject(importsField.value)) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', 'imports 必须为普通对象', { path: 'imports' });
  }
  const imports = importsField.present && isPlainObject(importsField.value) ? importsField.value : {};
  const createField = ownOn(options, 'createKernelSession');
  if (createField.present && createField.value !== undefined && typeof createField.value !== 'function') {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', 'createKernelSession 必须为函数', { path: 'createKernelSession' });
  }
  const customSessionFactory = createField.present && typeof createField.value === 'function';
  const createKernelSession = customSessionFactory
    ? createField.value
    : (exportsObj) => createV2KernelWarmupSession(exportsObj);

  const sources = ['layoutExports', 'layoutInstance', 'layoutBytes']
    .filter((key) => {
      const f = ownOn(options, key);
      return f.present && f.value !== undefined;
    });
  if (sources.length > 1) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', `layoutExports / layoutInstance / layoutBytes 只能提供其一（收到 ${sources.join(', ')}）`);
  }
  if (sources.length === 0 && !customSessionFactory) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', '需要 layoutExports / layoutInstance / layoutBytes（真实内核 session）或注入 createKernelSession');
  }

  // kernelEmptyStepMs 计时起点必须在 layout wasm compile/instantiate 之后读取
  // （与 M430 wx-engine-boot 对齐：kernelEmptyStepMs = afterKernel - afterFont，
  // instantiate 时长单列 wasmInstantiateMs，绝不混入 kernel 桶；否则 provider
  // 同时上报 wasmLayoutMs 时 instantiate 费用会被双算）。layoutBytes 路径先
  // 记录 instantiate 前的钟读、单列该分项；最终 startMs 在 instantiate 后才读。
  let instantiateMs = null;
  let instantiateEndMs = null;
  let layoutExports;
  if (sources[0] === 'layoutBytes') {
    const bytes = ownOn(options, 'layoutBytes').value;
    const isByteSource = bytes instanceof ArrayBuffer
      || (typeof SharedArrayBuffer !== 'undefined' && bytes instanceof SharedArrayBuffer)
      || ArrayBuffer.isView(bytes);
    if (!isByteSource) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', `layoutBytes 必须为 ArrayBuffer 或 ArrayBufferView（收到 ${describe(bytes)}）`, { path: 'layoutBytes', clock: clock.source });
    }
    const instantiateStartReading = readWarmupClockValue(clock);
    if (!instantiateStartReading.ok) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID, 'clock', instantiateStartReading.message, { clock: clock.source });
    }
    try {
      const instantiated = await WebAssembly.instantiate(bytes, imports);
      layoutExports = instantiated && instantiated.instance ? instantiated.instance.exports : instantiated;
    } catch (error) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'instantiate-wasm', `layout wasm 实例化失败：${safeErrorMessage(error)}`, {
        causeCode: error && typeof error.code === 'string' ? error.code : undefined,
        clock: clock.source,
      });
    }
    const instantiateEndReading = readWarmupClockValue(clock);
    if (!instantiateEndReading.ok) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID, 'clock', instantiateEndReading.message, { clock: clock.source });
    }
    const instantiateElapsed = instantiateEndReading.value - instantiateStartReading.value;
    if (typeof instantiateElapsed !== 'number' || !Number.isFinite(instantiateElapsed) || instantiateElapsed < 0) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID, 'clock', `wasmInstantiateMs 必须为有限非负数值（clock 非单调；收到 ${describe(instantiateElapsed)}）`, { clock: clock.source });
    }
    instantiateMs = roundBootMs(instantiateElapsed);
    // instantiate-end 读数即 kernelEmptyStepMs 计时起点（与 M430 afterFont
    // 同位）：startReading 之后直接复用，不再多读一次钟。
    instantiateEndMs = instantiateEndReading.value;
  } else if (sources[0] === 'layoutInstance') {
    const rawInstance = ownOn(options, 'layoutInstance').value;
    const inst = rawInstance && rawInstance.instance ? rawInstance.instance : rawInstance;
    layoutExports = inst && inst.exports ? inst.exports : null;
    if (layoutExports === null) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.INVALID_INPUT, 'options', 'layoutInstance 必须为 WebAssembly.Instance 或 { instance, exports }', { path: 'layoutInstance', clock: clock.source });
    }
  } else if (sources[0] === 'layoutExports') {
    layoutExports = ownOn(options, 'layoutExports').value;
  }

  let startMs;
  if (instantiateEndMs !== null) {
    startMs = instantiateEndMs;
  } else {
    const startReading = readWarmupClockValue(clock);
    if (!startReading.ok) {
      return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID, 'clock', startReading.message, { clock: clock.source });
    }
    startMs = startReading.value;
  }

  let session = null;
  let disposedAll = false;
  const cleanup = () => {
    if (session === null) return { attempted: false, disposeCalled: false, disposeAllCalled: false };
    let disposeCalled = false;
    let disposeAllCalled = false;
    try {
      if (typeof session.dispose === 'function') {
        session.dispose(M1_BOOT_PREWARM_TREE_KEY);
        disposeCalled = true;
      }
    } catch { /* best effort */ }
    if (!disposedAll) {
      try {
        if (typeof session.disposeAll === 'function') {
          session.disposeAll();
          disposeAllCalled = true;
        }
      } catch { /* best effort */ }
    }
    return { attempted: true, disposeCalled, disposeAllCalled };
  };
  const failWithCleanup = (code, stage, message, extra = {}) => bootWarmupFailure(code, stage, message, {
    ...extra,
    clock: clock.source,
    cleanup: cleanup(),
  });

  try {
    session = await createKernelSession(layoutExports, kernelSessionOptions);
  } catch (error) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'create-session', `createKernelSession 失败：${safeErrorMessage(error)}`, {
      causeCode: error && typeof error.code === 'string' ? error.code : undefined,
      clock: clock.source,
    });
  }
  if (session === null || typeof session !== 'object') {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'create-session', 'createKernelSession 必须返回 session 对象', { clock: clock.source });
  }
  for (const method of ['mountTree', 'sessionInfo', 'dispose', 'disposeAll']) {
    if (typeof session[method] !== 'function') {
      return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'create-session', `kernel session 缺少 ${method}()`);
    }
  }

  const descriptor = deepFreeze({ viewport: { ...viewport } });
  const descriptorErrors = validateM1BootPrewarmDescriptor(descriptor);
  if (descriptorErrors.length > 0) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'descriptor', descriptorErrors[0].message);
  }
  const countersBefore = readKernelTemplateTouchCounters(session);
  if (Object.keys(countersBefore).length > 0) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'verify', `kernel session 在空 descriptor 预热前已有模板触碰计数（${Object.keys(countersBefore).join(', ')}）`);
  }

  let mountResult;
  try {
    mountResult = await session.mountTree(M1_BOOT_PREWARM_TREE_KEY, descriptor);
  } catch (error) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'mount-tree', `mountTree('${M1_BOOT_PREWARM_TREE_KEY}') 抛错：${safeErrorMessage(error)}`, {
      causeCode: error && typeof error.code === 'string' ? error.code : undefined,
    });
  }
  if (!mountResult || typeof mountResult !== 'object') {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'mount-tree', 'mountTree 返回值必须为对象');
  }
  if (mountResult.status !== AUDIT_STATUS_OK) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'mount-tree', `空 descriptor 预热返回 status=${describe(mountResult.status)}（期望 ${AUDIT_STATUS_OK}）`);
  }
  if (mountResult.boxCount !== M1_BOOT_PREWARM_PROBE_BOX_COUNT) {
    const code = isFiniteNonNegative(mountResult.boxCount) && mountResult.boxCount > M1_BOOT_PREWARM_PROBE_BOX_COUNT
      ? M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED
      : M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED;
    return failWithCleanup(code, 'verify', `内核预热返回 boxCount=${describe(mountResult.boxCount)}（必须为 ${M1_BOOT_PREWARM_PROBE_BOX_COUNT} 个合成探针盒，超出即触碰了模板布局数据）`);
  }
  if (mountResult.needsFull !== false) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', `空 descriptor 预热返回 needsFull=${describe(mountResult.needsFull)}（必须为 false）`);
  }
  for (const [key, expected] of [['descriptorNodeCount', 0], ['templateCount', 0], ['templatesCompiled', 0], ['templateLevelWarmupPoints', 0]]) {
    const f = ownOn(mountResult, key);
    if (f.present && f.value !== expected) {
      return failWithCleanup(
        f.value > expected ? M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED : M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED,
        'verify',
        `空 descriptor 预热返回 ${key}=${describe(f.value)}（期望 ${expected}）`,
      );
    }
  }

  let info;
  try {
    info = session.sessionInfo(M1_BOOT_PREWARM_TREE_KEY);
  } catch (error) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', `sessionInfo 抛错：${safeErrorMessage(error)}`);
  }
  if (!info || typeof info !== 'object') {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', '空 descriptor 预热后 sessionInfo 必须返回 tree 信息');
  }
  if (info.internedStyleCount !== 1) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', `internedStyleCount=${describe(info.internedStyleCount)}（空 descriptor 期望 1 个空样式）`);
  }
  for (const key of ['nodeCount', 'templateCount', 'templatesCompiled']) {
    const f = ownOn(info, key);
    if (f.present && f.value !== 0) {
      return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'verify', `空 descriptor 预热后 sessionInfo.${key}=${describe(f.value)}（必须为 0）`);
    }
  }
  const countersAfterMount = readKernelTemplateTouchCounters(session);
  const mountViolations = counterDeltaViolations(countersBefore, countersAfterMount, 'templateTouches');
  if (mountViolations.length > 0) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'verify', mountViolations[0]);
  }

  let disposeResult;
  try {
    disposeResult = session.dispose(M1_BOOT_PREWARM_TREE_KEY);
  } catch (error) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'cleanup', `dispose 抛错：${safeErrorMessage(error)}`);
  }
  if (disposeResult !== true) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'cleanup', `dispose('${M1_BOOT_PREWARM_TREE_KEY}') 返回 ${describe(disposeResult)}（期望 true）`);
  }
  let infoAfterDispose;
  try {
    infoAfterDispose = session.sessionInfo(M1_BOOT_PREWARM_TREE_KEY);
  } catch (error) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'cleanup', `dispose 后 sessionInfo 抛错：${safeErrorMessage(error)}`);
  }
  if (infoAfterDispose !== null) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'cleanup', `dispose 后 sessionInfo 必须为 null（收到 ${describe(infoAfterDispose)}）`);
  }
  try {
    session.disposeAll();
    disposedAll = true;
  } catch (error) {
    return failWithCleanup(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'cleanup', `disposeAll 抛错：${safeErrorMessage(error)}`);
  }
  let stats;
  try {
    stats = session.stats;
  } catch (error) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', `读取 kernel session stats 抛错：${safeErrorMessage(error)}`, { clock: clock.source });
  }
  if (!stats || typeof stats !== 'object') {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', 'kernel session stats 缺失', { clock: clock.source });
  }
  if (stats.fullCount !== 1) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', `stats.fullCount=${describe(stats.fullCount)}（期望 1 次空 FULL step）`, { clock: clock.source });
  }
  if (stats.sessionFreeCount !== 1) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.KERNEL_WARMUP_FAILED, 'verify', `stats.sessionFreeCount=${describe(stats.sessionFreeCount)}（期望释放 1 个 session）`, { clock: clock.source });
  }
  const countersAfter = readKernelTemplateTouchCounters(session);
  const totalViolations = counterDeltaViolations(countersBefore, countersAfter, 'templateTouches');
  if (totalViolations.length > 0) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.TEMPLATE_DATA_TOUCHED, 'verify', totalViolations[0], { clock: clock.source });
  }
  const endReading = readWarmupClockValue(clock);
  if (!endReading.ok) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID, 'clock', endReading.message, { clock: clock.source });
  }
  const elapsed = endReading.value - startMs;
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) {
    return bootWarmupFailure(M1_BOOT_PREWARM_ERROR_CODES.CLOCK_INVALID, 'clock', `kernelEmptyStepMs 必须为有限非负数值（clock 非单调；收到 ${describe(elapsed)}）`, { clock: clock.source });
  }
  const kernelEmptyStepMs = roundBootMs(elapsed);
  return deepFreeze({
    schemaVersion: M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION,
    kind: M1_BOOT_PREWARM_KERNEL_WARMUP_KIND,
    tool: M1_BOOT_PREWARM_KERNEL_WARMUP_TOOL,
    ok: true,
    status: 'ok',
    treeKey: M1_BOOT_PREWARM_TREE_KEY,
    viewport: { ...viewport },
    descriptor,
    descriptorKeys: Object.keys(descriptor),
    descriptorNodeCount: 0,
    probeNodeCount: M1_BOOT_PREWARM_PROBE_NODE_COUNT,
    mountStatus: AUDIT_STATUS_OK,
    boxCount: mountResult.boxCount,
    needsFull: false,
    internedStyleCount: 1,
    disposeResult: true,
    fullCount: 1,
    sessionFreeCount: 1,
    kernelEmptyStepMs,
    timingMs: kernelEmptyStepMs,
    wasmInstantiateMs: instantiateMs,
    clock: clock.source,
    templateTouches: 0,
    templateTouchCounters: { before: countersBefore, after: countersAfter },
    negativeVerification: {
      templateLevelWarmupPoints: 0,
      templateDataTouched: false,
      templatesCompiled: 0,
      templateLayoutPerformed: false,
      templateDrawPerformed: false,
      glyphAtlasBuilt: false,
      kernelFullSteps: 1,
      kernelBoxCount: mountResult.boxCount,
      verified: true,
    },
    boundary: {
      ...M1_BOOT_PREWARM_BOUNDARY,
      scope: 'engine-level-zero-template-kernel-compile-warmup',
      completedBeforeFirstMount: true,
    },
    errors: [],
  });
}

function extractBootPrewarmFromDisclosure(disclosure) {
  if (!isPlainObject(disclosure)) return null;
  const bp = ownOn(disclosure, 'bootPrewarm');
  if (bp.present && !bp.unreadable && bp.value !== undefined) return { raw: bp.value, field: 'bootPrewarm' };
  const bpMs = ownOn(disclosure, 'bootPrewarmMs');
  if (bpMs.present && !bpMs.unreadable && bpMs.value !== undefined) {
    // 只有 bootPrewarmMs 数值而没有分项清单：仍送入校验器，缺项 fail-closed（绝不伪造 0）。
    return { raw: { bootPrewarmMs: bpMs.value }, field: 'bootPrewarmMs' };
  }
  return null;
}

function withPlanBootPrewarm(plan, disclosure) {
  if (plan === null || typeof plan !== 'object' || disclosure === null || disclosure === undefined) return plan;
  return deepFreeze({ ...plan, bootPrewarm: disclosure });
}

// Strict single-read JSON snapshot (same discipline as M369 cloneStrict):
// rejects non-finite numbers, undefined / functions / symbols / bigint, cycles,
// dangerous keys, throwing getters, sparse arrays, extra array properties and
// every object whose prototype is not Object.prototype.
function cloneStrictJson(value, valuePath, errors, seen, depth) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      errors.push({ code: 'invalid-number', path: valuePath || '$', message: `${valuePath || '$'} 必须为有限数值（收到 ${describe(value)}）` });
      return undefined;
    }
    return value;
  }
  if (type !== 'object') {
    errors.push({ code: 'invalid-type', path: valuePath || '$', message: `${valuePath || '$'} 必须为 JSON 值（收到 ${type}）` });
    return undefined;
  }
  if (depth > MAX_SNAPSHOT_DEPTH) {
    errors.push({ code: 'too-deep', path: valuePath || '$', message: `${valuePath || '$'} 超过最大嵌套深度 ${MAX_SNAPSHOT_DEPTH}` });
    return undefined;
  }
  if (seen.has(value)) {
    errors.push({ code: 'cyclic-input', path: valuePath || '$', message: `${valuePath || '$'} 存在循环引用（拒绝非 JSON 输入）` });
    return undefined;
  }
  seen.add(value);
  try {
    let isArr = false;
    try {
      isArr = Array.isArray(value);
    } catch {
      errors.push({ code: 'unreadable-field', path: valuePath || '$', message: `${valuePath || '$'} 无法判定数组形态` });
      return undefined;
    }
    let symbols = [];
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) {
      errors.push({ code: 'unexpected-symbol-key', path: valuePath || '$', message: `${valuePath || '$'} 含 symbol 键（拒绝非 JSON 输入）` });
    }
    if (isArr) {
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        errors.push({ code: 'unreadable-field', path: valuePath || '$', message: `${valuePath || '$'} 无法枚举数组键` });
        return undefined;
      }
      let len;
      try {
        len = value.length;
      } catch {
        errors.push({ code: 'unreadable-field', path: valuePath || '$', message: `${valuePath || '$'} length 无法读取（getter/Proxy 抛错）` });
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
        errors.push({ code: 'invalid-type', path: valuePath || '$', message: `${valuePath || '$'} 数组长度非法` });
        return undefined;
      }
      for (const key of keys) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
          errors.push({ code: 'unexpected-field', path: `${valuePath || ''}.${key}`, message: `${valuePath || ''}.${key} 不是合法数组下标（拒绝额外属性）` });
        }
      }
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const itemPath = `${valuePath || ''}[${i}]`;
        if (!hasOwn(value, i)) {
          errors.push({ code: 'invalid-type', path: itemPath, message: `${itemPath} 不能为稀疏数组空洞` });
          out.push(null);
          continue;
        }
        let item;
        try {
          item = value[i];
        } catch {
          errors.push({ code: 'unreadable-field', path: itemPath, message: `${itemPath} 无法读取（getter 抛错）` });
          out.push(null);
          continue;
        }
        const cloned = cloneStrictJson(item, itemPath, errors, seen, depth + 1);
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
      errors.push({ code: 'non-plain-object', path: valuePath || '$', message: `${valuePath || '$'} 必须为普通对象（收到原型 ${protoName}；拒绝原型继承、Object.create(null) 与类实例）` });
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      errors.push({ code: 'unreadable-field', path: valuePath || '$', message: `${valuePath || '$'} 无法枚举键` });
      return undefined;
    }
    const out = {};
    for (const key of keys) {
      const childPath = valuePath ? `${valuePath}.${key}` : key;
      if (DANGEROUS_KEYS.has(key)) {
        errors.push({ code: 'forbidden-key', path: childPath, message: `${childPath} 为不安全键名，拒绝输入` });
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch {
        errors.push({ code: 'unreadable-field', path: childPath, message: `${childPath} 无法读取（getter 抛错）` });
        continue;
      }
      if (child === undefined) {
        errors.push({ code: 'invalid-type', path: childPath, message: `${childPath} 不能为 undefined（非 JSON 值）` });
        continue;
      }
      const cloned = cloneStrictJson(child, childPath, errors, seen, depth + 1);
      if (cloned !== undefined) {
        Object.defineProperty(out, key, { value: cloned, enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function strictJsonSnapshot(value) {
  const errors = [];
  try {
    const cloned = cloneStrictJson(value, '', errors, new Set(), 0);
    if (errors.length > 0) return { ok: false, value: null, errors };
    return { ok: true, value: cloned, errors };
  } catch (error) {
    errors.push({ code: 'snapshot-threw', path: '$', message: safeErrorMessage(error) });
    return { ok: false, value: null, errors };
  }
}

function ownFieldSafe(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  try {
    return { present: true, value: obj[key] };
  } catch {
    return { present: true, value: undefined, unreadable: true };
  }
}

function makeGuardedError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.__m388Guarded = true;
  if (details !== undefined) error.details = details;
  return error;
}

// ---------------------------------------------------------------------------
// Driver binding resolution (pure; never invokes a driver)
// ---------------------------------------------------------------------------

function boundReadOuterMetaPlaceholder() {
  // Only used to build the M369 plan; the run path always binds readOuterMeta
  // to the M378 lock-protocol outerMeta.
  return Promise.reject(new Error('readOuterMeta is bound by the M378 lock-protocol outerMeta and must not be called directly'));
}

function emptyDriverBinding() {
  const callerProvided = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) callerProvided[name] = false;
  return {
    source: 'none',
    callerDrivers: {},
    callerProvided,
    callerReadOuterMetaProvided: false,
  };
}

function resolveDriverBinding(raw, pushError) {
  const result = emptyDriverBinding();
  const driversField = ownFieldSafe(raw, 'drivers');
  const depsField = ownFieldSafe(raw, 'driverDeps');
  const driversProvided = driversField.present && !driversField.unreadable && driversField.value !== undefined;
  const depsProvided = depsField.present && !depsField.unreadable && depsField.value !== undefined;
  if (driversProvided && depsProvided) {
    pushError('duplicate-driver-source', 'drivers', 'drivers 与 driverDeps 只能提供其一（拒绝矛盾驱动来源）');
    return result;
  }
  if (driversProvided) {
    const rawDrivers = driversField.value;
    if (!isPlainObject(rawDrivers)) {
      pushError('invalid-option', 'drivers', `drivers 必须为普通对象（函数映射，收到 ${describe(rawDrivers)}）`);
      return result;
    }
    result.source = 'drivers';
    let keys = [];
    try {
      keys = Object.keys(rawDrivers);
    } catch (error) {
      pushError('invalid-option', 'drivers', `drivers 键无法枚举：${safeErrorMessage(error)}`);
      return result;
    }
    for (const key of keys) {
      if (!M1_WINDOW_DRIVER_NAMES.includes(key)) {
        pushError('unexpected-driver', `drivers.${key}`, `未知驱动 ${key}（只接受 ${M1_WINDOW_DRIVER_NAMES.join(', ')}）`);
        continue;
      }
      let fn;
      try {
        fn = rawDrivers[key];
      } catch (error) {
        pushError('invalid-driver', `drivers.${key}`, `驱动 ${key} 无法读取：${safeErrorMessage(error)}`);
        continue;
      }
      if (typeof fn !== 'function') {
        pushError('invalid-driver', `drivers.${key}`, `驱动 ${key} 必须为函数（收到 ${describe(fn)}）`);
        continue;
      }
      if (key === 'readOuterMeta') {
        // Accepted for M369/M373 mapping parity but always overridden by the
        // lock-protocol outerMeta; only the bool is recorded for planning.
        result.callerReadOuterMetaProvided = true;
        result.callerProvided[key] = true;
      } else {
        result.callerDrivers[key] = fn;
        result.callerProvided[key] = true;
      }
    }
    return result;
  }
  if (depsProvided) {
    const rawDeps = depsField.value;
    if (!isPlainObject(rawDeps)) {
      pushError('invalid-option', 'driverDeps', `driverDeps 必须为普通对象（收到 ${describe(rawDeps)}）`);
      return result;
    }
    result.source = 'driverDeps';
    let forbiddenOuterMeta = false;
    for (const forbidden of ['outerMeta', 'outerMetaPath', 'outerMetaReadFile']) {
      if (hasOwn(rawDeps, forbidden)) {
        forbiddenOuterMeta = true;
        pushError(
          'driver-deps-outer-meta-forbidden',
          `driverDeps.${forbidden}`,
          `driverDeps 不得提供 ${forbidden}：outerMeta 必须由 M378 锁协议驱动产出并经 verifyM1WindowOuterMeta 复核（禁止调用方注入伪造窗口元数据）`,
        );
      }
    }
    if (forbiddenOuterMeta) return result;
    let created;
    try {
      created = createM1FormalWindowDrivers(rawDeps);
    } catch (error) {
      pushError('invalid-driver-deps', 'driverDeps', `createM1FormalWindowDrivers 拒绝 driverDeps：${safeErrorMessage(error)}`);
      return result;
    }
    for (const name of M1_WINDOW_DRIVER_NAMES) {
      if (name === 'readOuterMeta') continue;
      let fn;
      try {
        fn = created[name];
      } catch {
        fn = null;
      }
      if (typeof fn === 'function') {
        result.callerDrivers[name] = fn;
        result.callerProvided[name] = true;
      }
    }
    return result;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Lock option normalization (pure; never invokes probe/fs/clock)
// ---------------------------------------------------------------------------

function validateLockFsShape(fsValue) {
  if (!fsValue || typeof fsValue !== 'object') return 'lock.fs 必须为 node:fs 兼容对象';
  try {
    for (const method of FS_REQUIRED_METHODS) {
      if (typeof fsValue[method] !== 'function') return `lock.fs.${method} 必须为函数`;
    }
    if (typeof fsValue.writeFileSync !== 'function' && typeof fsValue.writeSync !== 'function') {
      return 'lock.fs 必须提供 writeFileSync 或 writeSync';
    }
  } catch (error) {
    return `lock.fs 无法读取：${safeErrorMessage(error)}`;
  }
  return null;
}

function summarizeLockPaths({ teamDirRaw, lockPathRaw, slotsDirRaw }) {
  const teamDir = teamDirRaw ? path.resolve(teamDirRaw) : null;
  let lockPath = lockPathRaw ? path.resolve(lockPathRaw) : null;
  let slotsDir = slotsDirRaw ? path.resolve(slotsDirRaw) : null;
  let resolvedTeamDir = teamDir;
  if (teamDir) {
    if (!lockPath) lockPath = path.join(teamDir, 'chrome.lock');
    if (!slotsDir) slotsDir = path.join(teamDir, 'slots');
  } else if (lockPath && slotsDir) {
    resolvedTeamDir = path.dirname(lockPath);
  }
  return {
    explicit: Boolean(teamDir) || Boolean(lockPath && slotsDir),
    teamDir: resolvedTeamDir,
    lockPath: lockPath || null,
    slotsDir: slotsDir || null,
    rawTeamDir: teamDirRaw || null,
    rawLockPath: lockPathRaw || null,
    rawSlotsDir: slotsDirRaw || null,
  };
}

// ---------------------------------------------------------------------------
// Options normalization + deterministic plan (dry-run, zero side effects)
// ---------------------------------------------------------------------------

function prepareRunnerInput(options) {
  const errors = [];
  const warnings = [];
  const pushError = (code, errorPath, message, details) => {
    const entry = {
      source: M1_FORMAL_WINDOW_RUN_TOOL,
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
    pushError('invalid-options', '$', `runner options 必须为普通对象（收到 ${describe(options)}）`);
    raw = null;
  }

  let dryRun = true;
  let windowId = M1_WINDOW_DEFAULT_WINDOW_ID;
  let phaseTimeoutMs = M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS;
  let generatedAt = null;
  let lockDriver = runFormalWindowLockDriver;
  let windowOutcome;
  let windowOutcomeProvided = false;
  let windowOutcomeKind = 'none';
  let bootPrewarmKind = 'none';
  let bootPrewarmOption;
  let staticBootPrewarmRaw = null;
  let bootPrewarmDisclosure = null;
  let driversInfo = emptyDriverBinding();
  const lockOptions = {};
  let lockRaw = {};
  let teamDirRaw = null;
  let lockPathRaw = null;
  let slotsDirRaw = null;

  if (raw !== null) {
    let keys = [];
    try {
      keys = Object.keys(raw);
    } catch (error) {
      pushError('invalid-options', '$', `options 键无法枚举：${safeErrorMessage(error)}`);
      keys = [];
    }
    for (const key of keys) {
      if (FORBIDDEN_OPTION_KEYS.includes(key)) {
        pushError('threshold-override-rejected', key, `options.${key} 被拒绝：M1 硬门阈值/窗口策略/窗口元数据锁定，不接受任何覆盖（硬门零放宽）`);
      } else if (!ALLOWED_OPTION_KEYS.includes(key)) {
        pushError('unexpected-option', key, `未知 options 字段 ${key}（只接受 ${ALLOWED_OPTION_KEYS.join(', ')}）`);
      }
    }

    const dryField = ownFieldSafe(raw, 'dryRun');
    if (dryField.present && !dryField.unreadable) {
      if (typeof dryField.value !== 'boolean') pushError('invalid-option', 'dryRun', `dryRun 必须为布尔值（收到 ${describe(dryField.value)}）`);
      else dryRun = dryField.value;
    }

    const windowIdField = ownFieldSafe(raw, 'windowId');
    if (windowIdField.present && !windowIdField.unreadable) {
      if (typeof windowIdField.value !== 'string' || windowIdField.value.trim().length === 0) {
        pushError('invalid-option', 'windowId', `windowId 必须为非空字符串（收到 ${describe(windowIdField.value)}）`);
      } else {
        windowId = windowIdField.value;
      }
    }

    const timeoutField = ownFieldSafe(raw, 'phaseTimeoutMs');
    if (timeoutField.present && !timeoutField.unreadable) {
      if (typeof timeoutField.value !== 'number' || !Number.isFinite(timeoutField.value)
        || !Number.isInteger(timeoutField.value) || timeoutField.value <= 0) {
        pushError('invalid-option', 'phaseTimeoutMs', `phaseTimeoutMs 必须为正整数毫秒（收到 ${describe(timeoutField.value)}）`);
      } else {
        phaseTimeoutMs = timeoutField.value;
      }
    }

    const generatedAtField = ownFieldSafe(raw, 'generatedAt');
    if (generatedAtField.present && !generatedAtField.unreadable) {
      if (typeof generatedAtField.value !== 'string' || generatedAtField.value.trim().length === 0
        || Number.isNaN(Date.parse(generatedAtField.value))) {
        pushError('invalid-option', 'generatedAt', `generatedAt 必须为可解析时间字符串（收到 ${describe(generatedAtField.value)}）`);
      } else {
        generatedAt = generatedAtField.value;
      }
    }

    const lockDriverField = ownFieldSafe(raw, 'lockDriver');
    if (lockDriverField.present && !lockDriverField.unreadable) {
      if (typeof lockDriverField.value !== 'function') {
        pushError('invalid-option', 'lockDriver', `lockDriver 必须为函数（收到 ${describe(lockDriverField.value)}）`);
      } else {
        lockDriver = lockDriverField.value;
      }
    }

    const outcomeField = ownFieldSafe(raw, 'windowOutcome');
    if (outcomeField.present && !outcomeField.unreadable && outcomeField.value !== undefined) {
      if (typeof outcomeField.value === 'function') {
        windowOutcome = outcomeField.value;
        windowOutcomeProvided = true;
        windowOutcomeKind = 'function';
      } else if (isPlainObject(outcomeField.value)) {
        windowOutcome = outcomeField.value;
        windowOutcomeProvided = true;
        windowOutcomeKind = 'object';
      } else {
        pushError('invalid-option', 'windowOutcome', `windowOutcome 必须为普通对象或函数（收到 ${describe(outcomeField.value)}）`);
      }
    }

    // M443: bootPrewarm provider/callback 或分项对象（execute 阶段在锁外调用；dry-run 零调用）
    const bootPrewarmField = ownFieldSafe(raw, 'bootPrewarm');
    if (bootPrewarmField.present && bootPrewarmField.unreadable) {
      pushError('invalid-option', 'bootPrewarm', 'bootPrewarm 无法读取（getter 抛错）');
    } else if (bootPrewarmField.present && bootPrewarmField.value !== undefined) {
      if (typeof bootPrewarmField.value === 'function') {
        bootPrewarmKind = 'provider';
        bootPrewarmOption = bootPrewarmField.value;
      } else if (isPlainObject(bootPrewarmField.value)) {
        bootPrewarmKind = 'object';
        bootPrewarmOption = bootPrewarmField.value;
      } else {
        pushError('invalid-option', 'bootPrewarm', `bootPrewarm 必须为引擎级 boot 分项对象或 provider 函数（收到 ${describe(bootPrewarmField.value)}）`);
      }
    }

    for (const pathKey of LOCK_PATH_KEYS) {
      const topField = ownFieldSafe(raw, pathKey);
      if (topField.present && !topField.unreadable && topField.value !== undefined) {
        if (typeof topField.value !== 'string' || topField.value.trim().length === 0) {
          pushError('invalid-option', pathKey, `${pathKey} 必须为非空字符串路径（收到 ${describe(topField.value)}）`);
        } else if (pathKey === 'teamDir') teamDirRaw = topField.value;
        else if (pathKey === 'lockPath') lockPathRaw = topField.value;
        else slotsDirRaw = topField.value;
      }
    }

    const lockField = ownFieldSafe(raw, 'lock');
    if (lockField.present && !lockField.unreadable && lockField.value !== undefined) {
      if (!isPlainObject(lockField.value)) {
        pushError('invalid-option', 'lock', `lock 必须为普通对象（M378 锁协议驱动选项，收到 ${describe(lockField.value)}）`);
      } else {
        lockRaw = lockField.value;
      }
    }

    if (lockRaw !== null) {
      let lockKeys = [];
      try {
        lockKeys = Object.keys(lockRaw);
      } catch (error) {
        pushError('invalid-option', 'lock', `lock 键无法枚举：${safeErrorMessage(error)}`);
        lockKeys = [];
      }
      for (const key of lockKeys) {
        if (FORBIDDEN_LOCK_OPTION_KEYS.includes(key)) {
          const code = key === 'runInWindow'
            ? 'lock-option-forbidden'
            : (['thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy'].includes(key)
              ? 'threshold-override-rejected'
              : 'lock-option-forbidden');
          pushError(code, `lock.${key}`, `lock.${key} 被拒绝：${key === 'runInWindow' ? 'runInWindow 由 runner 自行注入（M1 窗内臂）' : '窗口/阈值/outerMeta 证据由锁协议驱动现场产出，不接受调用方注入'} `);
          continue;
        }
        if (!ALLOWED_LOCK_OPTION_KEYS.includes(key)) {
          pushError('unexpected-lock-option', `lock.${key}`, `未知 lock 选项 lock.${key}（只接受 M378 锁协议驱动支持的选项）`);
          continue;
        }
        const field = ownFieldSafe(lockRaw, key);
        if (!field.present || field.unreadable) continue;
        if (LOCK_PATH_KEYS.includes(key)) {
          if (field.value === undefined) continue;
          if (typeof field.value !== 'string' || field.value.trim().length === 0) {
            pushError('invalid-option', `lock.${key}`, `lock.${key} 必须为非空字符串路径（收到 ${describe(field.value)}）`);
            continue;
          }
          const topField = ownFieldSafe(raw, key);
          const topPresent = topField.present && !topField.unreadable && topField.value !== undefined;
          if (topPresent) {
            pushError('duplicate-option', key, `${key} 同时在顶层与 lock 内提供（只能提供其一）`);
            continue;
          }
          if (key === 'teamDir') teamDirRaw = field.value;
          else if (key === 'lockPath') lockPathRaw = field.value;
          else slotsDirRaw = field.value;
          continue;
        }
        lockOptions[key] = field.value;
      }
    }

    const probeChromeField = ownFieldSafe(lockOptions, 'probeChrome');
    if (probeChromeField.present && !probeChromeField.unreadable && typeof probeChromeField.value !== 'function') {
      pushError('invalid-option', 'lock.probeChrome', `lock.probeChrome 必须为函数（收到 ${describe(probeChromeField.value)}）`);
    }
    const runProbesField = ownFieldSafe(lockOptions, 'runProbes');
    if (runProbesField.present && !runProbesField.unreadable
      && typeof runProbesField.value !== 'function' && !isPlainObject(runProbesField.value)) {
      pushError('invalid-option', 'lock.runProbes', 'lock.runProbes 必须为函数或 phase 键控对象');
    }
    for (const fnKey of ['runOuterProbe', 'runHostLoad', 'listSlots', 'onDrainSample']) {
      const field = ownFieldSafe(lockOptions, fnKey);
      if (field.present && !field.unreadable && typeof field.value !== 'function') {
        pushError('invalid-option', `lock.${fnKey}`, `lock.${fnKey} 若提供必须为函数（收到 ${describe(field.value)}）`);
      }
    }
    const aggregateField = ownFieldSafe(lockOptions, 'probeAggregate');
    if (aggregateField.present && !aggregateField.unreadable) {
      if (typeof aggregateField.value !== 'string' || !PROBE_AGGREGATE_MODES.has(aggregateField.value)) {
        pushError('invalid-option', 'lock.probeAggregate', `lock.probeAggregate 必须为 ${[...PROBE_AGGREGATE_MODES].join(', ')} 之一（收到 ${describe(aggregateField.value)}）`);
      }
    }
    const fsField = ownFieldSafe(lockOptions, 'fs');
    if (fsField.present && !fsField.unreadable && fsField.value !== undefined) {
      const fsProblem = validateLockFsShape(fsField.value);
      if (fsProblem !== null) pushError('invalid-lock-fs', 'lock.fs', fsProblem);
    }
    for (const timeoutKey of ['inWindowTimeoutMs', 'runInWindowTimeoutMs']) {
      const field = ownFieldSafe(lockOptions, timeoutKey);
      if (field.present && !field.unreadable && field.value !== undefined) {
        if (typeof field.value !== 'number' || !Number.isFinite(field.value) || field.value < 0) {
          pushError('invalid-option', `lock.${timeoutKey}`, `lock.${timeoutKey} 必须为非负有限数值毫秒（0 表示关闭；收到 ${describe(field.value)}）`);
        }
      }
    }
    const tokenField = ownFieldSafe(lockOptions, 'token');
    if (tokenField.present && !tokenField.unreadable && tokenField.value !== undefined) {
      if (typeof tokenField.value !== 'string' && typeof tokenField.value !== 'function') {
        pushError('invalid-option', 'lock.token', `lock.token 必须为非空字符串或返回字符串的函数（收到 ${describe(tokenField.value)}）`);
      } else if (typeof tokenField.value === 'string' && tokenField.value.length === 0) {
        pushError('invalid-option', 'lock.token', 'lock.token 字符串不能为空');
      }
    }
    const pidField = ownFieldSafe(lockOptions, 'pid');
    if (pidField.present && !pidField.unreadable && pidField.value !== undefined) {
      if (typeof pidField.value !== 'number' || !Number.isFinite(pidField.value)) {
        pushError('invalid-option', 'lock.pid', `lock.pid 必须为有限数值（收到 ${describe(pidField.value)}）`);
      }
    }

    driversInfo = resolveDriverBinding(raw, pushError);
  }

  // ---- M443: bootPrewarm disclosure (static option / driverDeps prepare.disclosure / provider pending) ----
  if (raw !== null && bootPrewarmKind === 'none') {
    const depsField = ownFieldSafe(raw, 'driverDeps');
    if (depsField.present && !depsField.unreadable && isPlainObject(depsField.value)) {
      const prepField = ownFieldSafe(depsField.value, 'prepare');
      if (prepField.present && !prepField.unreadable && isPlainObject(prepField.value)) {
        const discField = ownFieldSafe(prepField.value, 'disclosure');
        if (discField.present && !discField.unreadable && isPlainObject(discField.value)) {
          const extracted = extractBootPrewarmFromDisclosure(discField.value);
          if (extracted !== null) {
            staticBootPrewarmRaw = extracted.raw;
            bootPrewarmKind = 'driverDeps';
          }
        }
      }
    }
  }
  if (bootPrewarmKind === 'provider') {
    bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(undefined, { source: 'provider', pending: true });
  } else if (bootPrewarmKind === 'object') {
    bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(bootPrewarmOption, { source: 'option' });
    if (!bootPrewarmDisclosure.ok) {
      const first = bootPrewarmDisclosure.errors[0];
      pushError(
        'boot-prewarm-invalid',
        'bootPrewarm',
        `bootPrewarm 分项非法/缺项（fail-closed，不得伪造成 0）：${first ? `[${first.code}] ${first.message}` : 'invalid'}`,
        { errors: bootPrewarmDisclosure.errors },
      );
    }
  } else if (bootPrewarmKind === 'driverDeps') {
    bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(staticBootPrewarmRaw, { source: 'driverDeps-disclosure' });
    if (!bootPrewarmDisclosure.ok) {
      const first = bootPrewarmDisclosure.errors[0];
      pushError(
        'boot-prewarm-invalid',
        'driverDeps.prepare.disclosure.bootPrewarm',
        `driverDeps.prepare.disclosure.bootPrewarm 分项非法/缺项（fail-closed，不得伪造成 0）：${first ? `[${first.code}] ${first.message}` : 'invalid'}`,
        { errors: bootPrewarmDisclosure.errors },
      );
    }
  } else {
    bootPrewarmDisclosure = buildM1BootPrewarmDisclosure(undefined, { source: 'none' });
  }

  const paths = summarizeLockPaths({ teamDirRaw, lockPathRaw, slotsDirRaw });

  let rawBaseline = undefined;
  for (const key of ['probeBaseline', 'baselineProbe', 'baselineThroughput']) {
    if (hasOwn(lockOptions, key) && lockOptions[key] !== undefined && lockOptions[key] !== null) {
      rawBaseline = lockOptions[key];
      break;
    }
  }
  let baselineValid = false;
  let baselinePresent = false;
  if (rawBaseline !== undefined) {
    baselinePresent = true;
    if (typeof rawBaseline === 'number' && Number.isFinite(rawBaseline) && rawBaseline > 0) {
      baselineValid = true;
    } else {
      pushError('invalid-probe-baseline', 'lock.probeBaseline', `冻结探针基线必须为正有限数值（收到 ${describe(rawBaseline)}）`);
    }
  }
  const probeChromeProvided = typeof lockOptions.probeChrome === 'function';

  const missingDrivers = M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS.filter((name) => driversInfo.callerProvided[name] !== true);
  const missingLock = [];
  if (!paths.explicit) {
    missingLock.push({ id: 'lock-paths', message: 'run 模式必须显式提供 teamDir 或 lockPath + slotsDir（绝不默认解析真实 .team/）' });
  }
  if (!probeChromeProvided) {
    missingLock.push({ id: 'probe-chrome', message: '必须注入 lock.probeChrome（纯 Node 无浏览器；测试注入假实现）' });
  }
  if (!baselinePresent) {
    missingLock.push({ id: 'probe-baseline', message: '必须提供 lock.probeBaseline（冻结探针基线，正有限数值）' });
  }

  const planDrivers = { ...driversInfo.callerDrivers, readOuterMeta: boundReadOuterMetaPlaceholder };
  let m369Plan = null;
  if (raw !== null) {
    const planOptions = {
      drivers: planDrivers,
      windowId,
      phaseTimeoutMs,
      dryRun,
    };
    if (generatedAt !== null) planOptions.generatedAt = generatedAt;
    try {
      m369Plan = buildM1WindowPlan(planOptions);
    } catch (error) {
      pushError('orchestrator-plan-threw', '$', `buildM1WindowPlan 抛错：${safeErrorMessage(error)}`);
    }
  }
  if (m369Plan !== null && Array.isArray(m369Plan.errors) && m369Plan.errors.length > 0) {
    const seen = new Set(errors.map((e) => `${e.code}|${e.path}|${e.message}`));
    for (const e of m369Plan.errors) {
      const key = `${e.code}|${e.path}|${e.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pushError(e.code, e.path, e.message);
    }
  }

  const planOk = errors.length === 0;
  const ready = planOk && missingDrivers.length === 0 && missingLock.length === 0;

  const plan = deepFreeze({
    ok: planOk,
    schemaVersion: M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
    kind: M1_FORMAL_WINDOW_RUN_KIND,
    tool: M1_FORMAL_WINDOW_RUN_TOOL,
    dryRun: true,
    mode: dryRun ? 'dry-run' : 'execute',
    ready,
    windowId,
    generatedAt,
    phaseTimeoutMs,
    windowOutcome: { provided: windowOutcomeProvided, kind: windowOutcomeKind },
    drivers: {
      source: driversInfo.source,
      required: [...M1_WINDOW_DRIVER_NAMES],
      callerRequired: [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS],
      callerProvided: { ...driversInfo.callerProvided },
      callerReadOuterMetaProvided: driversInfo.callerReadOuterMetaProvided,
      boundByRunner: [...M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS],
      missing: [...missingDrivers],
      ready: missingDrivers.length === 0,
    },
    lockProtocol: {
      tool: FORMAL_WINDOW_LOCK_DRIVER_TOOL,
      schemaVersion: FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
      explicitPathsRequired: true,
      paths: {
        explicit: paths.explicit,
        teamDir: paths.teamDir,
        lockPath: paths.lockPath,
        slotsDir: paths.slotsDir,
      },
      probeBaselineProvided: baselineValid,
      probeChromeProvided,
      lockedOuterMetaFieldCount: FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length,
      defaults: FORMAL_WINDOW_LOCK_DEFAULTS,
      exitCodes: FORMAL_WINDOW_LOCK_EXIT_CODES,
      lockDriverInjected: lockDriver !== runFormalWindowLockDriver,
    },
    orchestrator: {
      schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
      kind: M1_WINDOW_ORCHESTRATOR_KIND,
      phases: [...M1_WINDOW_PHASE_IDS],
      inWindowPhaseIds: [...M1_WINDOW_IN_WINDOW_PHASE_IDS],
      lockedOuterMetaFieldCount: M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length,
      plan: m369Plan,
    },
    flow: [
      {
        stage: 'pre-lock-prep',
        owner: 'm1-orchestrator-driver',
        driver: 'prepareWindow',
        inWindow: false,
        outsideLock: true,
        description: '锁外预锁准备：正式环境 manifest + environment/evidenceLayers/disclosure',
      },
      {
        stage: 'lock-protocol',
        owner: 'm378-lock-driver',
        inWindow: true,
        steps: [...M1_FORMAL_WINDOW_RUN_LOCK_STEPS],
        description: 'M378 干净窗锁协议：排空→原子建锁→探针→runInWindow（7 个 M1 窗内臂）→尾态→按归属 rename 释放→27 字段 outerMeta',
      },
      {
        stage: 'm1-orchestrator',
        owner: 'm369-orchestrator',
        phases: [...M1_WINDOW_PHASE_IDS],
        description: 'M369 12 阶段：捕获产物重放校验 + 真实 outerMeta 复核 + M347 装配 + M1 producer + M1 evaluator',
      },
    ],
    exitCodes: M1_FORMAL_WINDOW_RUN_EXIT_CODES,
    lockedOuterMetaFields: [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS],
    bootPrewarm: bootPrewarmDisclosure,
    guards: {
      browserLaunchedByRunner: false,
      reportsWrite: false,
      reportsWriteDefaultRefused: true,
      actualTeamPathDefault: false,
      hardGateOverridesAccepted: false,
      signalPropagatedToWindowTask: true,
      lockReleasedOnFailureOrTimeout: true,
      outerMetaVerifiedByM369: true,
      readOuterMetaBoundByLockOuterMeta: true,
    },
    missing: {
      drivers: [...missingDrivers],
      lock: missingLock.map((item) => ({ ...item })),
    },
    errors,
    warnings,
    notes: [
      'dry-run 计划：只描述组合流程/阶段/驱动绑定/锁定守卫；不调用任何驱动、不探测或创建锁、不启动浏览器、不写文件',
    ],
  });

  return {
    dryRun,
    plan,
    resolved: {
      dryRun,
      windowId,
      phaseTimeoutMs,
      generatedAt,
      lockDriver,
      windowOutcome,
      windowOutcomeProvided,
      lockOptions,
      paths,
      callerDrivers: driversInfo.callerDrivers,
      bootPrewarmKind,
      bootPrewarmOption,
      staticBootPrewarmRaw,
    },
  };
}

/**
 * Pure deterministic dry-run plan for the M1 formal single-window runner.
 * Never invokes a driver / probe / fs / clock; deeply frozen.
 * @param {object} [options]
 */
export function buildM1FormalWindowRunPlan(options = {}) {
  return prepareRunnerInput(options).plan;
}

// ---------------------------------------------------------------------------
// Guarded driver invocation (ctx.signal abort + per-phase timeout)
// ---------------------------------------------------------------------------

function invokeGuarded(fn, args, { timeoutMs, signal, timerSet, timerClear, phaseId, timeoutCode }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timerId = null;
    const cleanup = () => {
      if (timerId !== null) {
        try { timerClear(timerId); } catch { /* ignore */ }
        timerId = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    };
    const finish = (isError, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (isError) reject(value);
      else resolve(value);
    };
    const onAbort = () => finish(true, makeGuardedError('window-signal-aborted', `锁协议 ctx.signal 中止，阶段 ${phaseId} 被取消`));
    if (signal && signal.aborted) {
      finish(true, makeGuardedError('window-signal-aborted', `锁协议 ctx.signal 已中止，阶段 ${phaseId} 不再启动`));
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
    }
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      try {
        timerId = timerSet(() => finish(true, makeGuardedError(timeoutCode, `阶段 ${phaseId} 超过单阶段时间预算 ${timeoutMs}ms`, { timeoutMs })), timeoutMs);
      } catch {
        timerId = null;
      }
    }
    let returned;
    try {
      returned = fn(...args);
    } catch (error) {
      finish(true, error);
      return;
    }
    Promise.resolve(returned).then((value) => finish(false, value), (error) => finish(true, error));
  });
}

function describeGuardedFailure(error, { phaseId, driverName, timeoutCode }) {
  if (error && error.__m388Guarded === true && error.code === 'window-signal-aborted') {
    return {
      code: 'window-signal-aborted',
      phase: phaseId,
      driver: driverName,
      message: `锁协议 ctx.signal 中止，阶段 ${phaseId} 被取消`,
    };
  }
  if (error && error.__m388Guarded === true && (error.code === timeoutCode || error.code === 'in-window-driver-timeout' || error.code === 'phase-timeout')) {
    const details = error.details && typeof error.details === 'object' ? { ...error.details } : {};
    const failure = {
      code: error.code,
      phase: phaseId,
      driver: driverName,
      message: error.message,
    };
    if (typeof details.timeoutMs === 'number') failure.timeoutMs = details.timeoutMs;
    if (Object.keys(details).length > 0) failure.details = details;
    return failure;
  }
  const driverCode = error && typeof error.code === 'string' && error.code.length > 0 ? error.code : null;
  return {
    code: 'driver-threw',
    phase: phaseId,
    driver: driverName,
    driverCode,
    message: `驱动 ${driverName} 抛错：${safeErrorMessage(error)}`,
  };
}

// ---------------------------------------------------------------------------
// Result builders
// ---------------------------------------------------------------------------

function makeRunResult(plan, patch) {
  const base = {
    schemaVersion: M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
    kind: M1_FORMAL_WINDOW_RUN_KIND,
    tool: M1_FORMAL_WINDOW_RUN_TOOL,
    dryRun: false,
    executed: false,
    stage: 'preflight',
    ok: false,
    windowValid: false,
    formalPass: false,
    overallPass: false,
    exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR,
    windowId: plan ? plan.windowId : M1_WINDOW_DEFAULT_WINDOW_ID,
    generatedAt: plan ? plan.generatedAt : null,
    plan: plan || null,
    preLockPrep: false,
    lockProtocol: null,
    outerMeta: null,
    outerMetaVerification: null,
    orchestrator: null,
    bundle: null,
    report: null,
    verdict: null,
    verdictCrossCheck: null,
    errors: [],
    warnings: plan && Array.isArray(plan.warnings) ? plan.warnings.slice() : [],
    notes: [],
  };
  return deepFreeze({ ...base, ...patch });
}

function buildPreflightFailure(plan) {
  const errors = [];
  const seen = new Set();
  const push = (entry) => {
    const key = `${entry.code}|${entry.path === undefined ? '' : entry.path}|${entry.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push(entry);
  };
  for (const e of plan.errors) {
    push({
      source: e.source || M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'preflight',
      code: e.code,
      path: e.path,
      message: e.message,
    });
  }
  for (const name of plan.missing.drivers) {
    push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'preflight',
      code: 'missing-driver',
      path: `drivers.${name}`,
      phase: M1_WINDOW_DRIVER_PHASE_MAP[name] || null,
      message: `缺少必需驱动 ${name}（阶段 ${M1_WINDOW_DRIVER_PHASE_MAP[name] || 'unknown'} 无法执行；readOuterMeta 由 runner 绑定锁协议 outerMeta）`,
    });
  }
  for (const item of plan.missing.lock) {
    const code = item.id === 'lock-paths'
      ? 'missing-lock-config'
      : item.id === 'probe-chrome'
        ? 'missing-probe-chrome'
        : item.id === 'probe-baseline'
          ? 'missing-probe-baseline'
          : `missing-${item.id}`;
    push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'preflight',
      code,
      path: 'lock',
      message: item.message,
    });
  }
  if (errors.length === 0) {
    push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'preflight',
      code: 'preflight-failed',
      path: '$',
      message: 'preflight 未通过（fail-closed）',
    });
  }
  return makeRunResult(plan, {
    dryRun: false,
    executed: false,
    stage: 'preflight',
    ok: false,
    windowValid: false,
    formalPass: false,
    overallPass: false,
    exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR,
    errors,
    notes: ['preflight 失败：未调用任何驱动、未探测/创建锁、未启动浏览器、未写文件'],
  });
}

function windowFailureToError(failure) {
  const error = {
    source: M1_FORMAL_WINDOW_RUN_TOOL,
    stage: 'lock-protocol',
    code: typeof failure.code === 'string' && failure.code.length > 0 ? failure.code : 'in-window-task-failed',
    message: typeof failure.message === 'string' && failure.message.length > 0 ? failure.message : '窗内任务失败（fail-closed）',
  };
  if (failure.phase !== undefined && failure.phase !== null) error.phase = failure.phase;
  if (failure.driver !== undefined && failure.driver !== null) error.driver = failure.driver;
  if (failure.driverCode) error.driverCode = failure.driverCode;
  if (failure.timeoutMs !== undefined) error.timeoutMs = failure.timeoutMs;
  if (failure.details) error.details = failure.details;
  return error;
}

function pickPlainFields(value, keys) {
  if (!isPlainObject(value)) return null;
  const out = {};
  for (const key of keys) {
    let field;
    try {
      field = hasOwn(value, key) ? value[key] : undefined;
    } catch {
      field = undefined;
    }
    out[key] = field === undefined ? null : field;
  }
  return out;
}

function summarizeLockProtocol(lockResult) {
  if (!isPlainObject(lockResult)) return null;
  const read = (key) => {
    try {
      return hasOwn(lockResult, key) ? lockResult[key] : undefined;
    } catch {
      return undefined;
    }
  };
  const raw = {
    tool: typeof read('tool') === 'string' ? read('tool') : null,
    schemaVersion: typeof read('schemaVersion') === 'number' && Number.isFinite(read('schemaVersion')) ? read('schemaVersion') : null,
    ok: read('ok') === true,
    windowValid: read('windowValid') === true,
    aborted: typeof read('aborted') === 'string' ? read('aborted') : null,
    abortedMessage: typeof read('abortedMessage') === 'string' ? read('abortedMessage') : null,
    drain: pickPlainFields(read('drain'), ['ran', 'ok', 'code', 'drainTimedOut', 'rounds', 'elapsedMs']),
    release: pickPlainFields(read('release'), ['released', 'code', 'lockExistsAfterRelease', 'foreignLock', 'releasedPath', 'mode']),
    inWindow: pickPlainFields(read('inWindow'), ['ran', 'timedOut', 'threw', 'error', 'exitCode', 'durationMs']),
  };
  const snap = strictJsonSnapshot(raw);
  if (snap.ok && isPlainObject(snap.value)) return snap.value;
  return {
    tool: null,
    schemaVersion: null,
    ok: read('ok') === true,
    windowValid: read('windowValid') === true,
    aborted: typeof read('aborted') === 'string' ? read('aborted') : null,
    abortedMessage: null,
    drain: null,
    release: null,
    inWindow: null,
  };
}

function summarizeOrchestrator(orch) {
  if (!isPlainObject(orch)) return null;
  const raw = {
    ok: orch.ok === true,
    schemaVersion: typeof orch.schemaVersion === 'string' ? orch.schemaVersion : null,
    kind: typeof orch.kind === 'string' ? orch.kind : null,
    dryRun: orch.dryRun === true,
    executed: orch.executed === true,
    windowId: typeof orch.windowId === 'string' ? orch.windowId : null,
    generatedAt: typeof orch.generatedAt === 'string' ? orch.generatedAt : null,
    formalPass: orch.formalPass === true,
    overallPass: orch.overallPass === true,
    state: orch.state === undefined ? null : orch.state,
    phases: Array.isArray(orch.phases) ? orch.phases : [],
    errors: Array.isArray(orch.errors) ? orch.errors : [],
    warnings: Array.isArray(orch.warnings) ? orch.warnings : [],
    verdictCrossCheck: orch.verdictCrossCheck === undefined ? null : orch.verdictCrossCheck,
    outerMetaVerification: orch.outerMetaVerification === undefined ? null : orch.outerMetaVerification,
    artifacts: orch.artifacts === undefined ? null : orch.artifacts,
  };
  const snap = strictJsonSnapshot(raw);
  if (snap.ok && isPlainObject(snap.value)) return snap.value;
  return null;
}

function currentTimeMs(lockOptions) {
  if (lockOptions && typeof lockOptions.now === 'function') {
    try {
      const value = lockOptions.now();
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    } catch {
      // fall back to wall clock
    }
  }
  return Date.now();
}

function resolveRunGeneratedAt(plan, lockOptions) {
  if (plan.generatedAt !== null) return plan.generatedAt;
  const ms = currentTimeMs(lockOptions);
  try {
    return new Date(ms).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------
// Main runner
// ---------------------------------------------------------------------------

/**
 * Run (or plan) the M1 formal single window end to end.
 * Defaults to dry-run (plan only, no driver/probe/fs/clock invocation).
 * @param {object} [options]
 * @returns {Promise<object>} deeply frozen structured result
 */
export async function runM1FormalWindowRunner(options = {}) {
  const prepared = prepareRunnerInput(options);
  let plan = prepared.plan;

  // ---- dry-run: zero side effects ----
  if (prepared.dryRun) {
    return makeRunResult(plan, {
      dryRun: true,
      executed: false,
      stage: 'dry-run',
      ok: plan.ok,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: plan.ok ? M1_FORMAL_WINDOW_RUN_EXIT_CODES.PASS : M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR,
      generatedAt: plan.generatedAt,
      errors: plan.errors.map((e) => ({ ...e })),
      notes: ['dry-run：仅输出计划；未调用任何驱动、未探测/创建锁、未启动浏览器、未写文件；formalPass/overallPass 恒为 false'],
    });
  }

  // ---- run mode preflight (exit 2, nothing touched) ----
  if (plan.errors.length > 0 || plan.missing.drivers.length > 0 || plan.missing.lock.length > 0) {
    return buildPreflightFailure(plan);
  }

  const {
    windowId, phaseTimeoutMs, lockDriver, windowOutcome, lockOptions, paths, callerDrivers,
    bootPrewarmKind, bootPrewarmOption,
  } = prepared.resolved;
  const timerSet = typeof lockOptions.setTimeout === 'function' ? lockOptions.setTimeout : setTimeout;
  const timerClear = typeof lockOptions.clearTimeout === 'function' ? lockOptions.clearTimeout : clearTimeout;
  const runGeneratedAt = resolveRunGeneratedAt(plan, lockOptions);
  const errors = [];
  const warnings = plan.warnings.slice();
  const notes = [];

  // ---- M443: engine-level boot prewarm provider (pre-lock, outside the timed window) ----
  let resolvedBootPrewarm = plan.bootPrewarm;
  if (bootPrewarmKind === 'provider') {
    const providerCtx = deepFreeze({
      windowId,
      phaseId: 'pre-lock-prep',
      inWindow: false,
      lockHeld: false,
      timeoutMs: phaseTimeoutMs,
      hook: 'bootPrewarm',
    });
    let rawProviderResult;
    try {
      rawProviderResult = await bootPrewarmOption(providerCtx);
    } catch (error) {
      const failedDisclosure = buildM1BootPrewarmDisclosure(undefined, {
        source: 'provider',
        failed: true,
        message: `bootPrewarm provider 抛错：${safeErrorMessage(error)}`,
      });
      errors.push({
        source: M1_FORMAL_WINDOW_RUN_TOOL,
        stage: 'pre-lock-prep',
        code: 'boot-prewarm-provider-threw',
        path: 'bootPrewarm',
        message: `bootPrewarm provider 抛错（锁外、建锁前 fail-closed）：${safeErrorMessage(error)}`,
      });
      return makeRunResult(withPlanBootPrewarm(plan, failedDisclosure), {
        dryRun: false,
        executed: true,
        stage: 'pre-lock-prep',
        ok: false,
        windowValid: false,
        formalPass: false,
        overallPass: false,
        exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
        generatedAt: runGeneratedAt,
        preLockPrep: true,
        errors,
        warnings,
        notes: ['bootPrewarm provider 抛错：未调用 prepareWindow/窗内臂、未探测/创建锁，fail-closed 返回结构化拒绝'],
      });
    }
    const providerDisclosure = buildM1BootPrewarmDisclosure(rawProviderResult, { source: 'provider' });
    if (!providerDisclosure.ok) {
      const first = providerDisclosure.errors[0];
      errors.push({
        source: M1_FORMAL_WINDOW_RUN_TOOL,
        stage: 'pre-lock-prep',
        code: 'boot-prewarm-invalid',
        path: 'bootPrewarm',
        message: `bootPrewarm provider 返回分项非法/缺项（fail-closed，不得伪造成 0）：${first ? `[${first.code}] ${first.message}` : 'invalid'}`,
        details: { errors: providerDisclosure.errors },
      });
      return makeRunResult(withPlanBootPrewarm(plan, providerDisclosure), {
        dryRun: false,
        executed: true,
        stage: 'pre-lock-prep',
        ok: false,
        windowValid: false,
        formalPass: false,
        overallPass: false,
        exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
        generatedAt: runGeneratedAt,
        preLockPrep: true,
        errors,
        warnings,
        notes: ['bootPrewarm provider 分项缺项/非法：未调用 prepareWindow/窗内臂、未探测/创建锁，fail-closed 返回结构化拒绝'],
      });
    }
    resolvedBootPrewarm = providerDisclosure;
    plan = withPlanBootPrewarm(plan, providerDisclosure);
  }
  const resolvePrepareBootPrewarm = bootPrewarmKind === 'none' || bootPrewarmKind === 'driverDeps';
  let prepareBootPrewarm = null;
  let prepareBootPrewarmInvalid = null;

  // ---- 1. pre-lock prep (OUTSIDE the lock) ----
  const prepCtx = deepFreeze({
    windowId,
    phaseId: 'pre-lock-prep',
    inWindow: false,
    timeoutMs: phaseTimeoutMs,
  });
  let prepSnapshot = null;
  let prepFailure = null;
  try {
    const rawPrep = await invokeGuarded(callerDrivers.prepareWindow, [prepCtx], {
      timeoutMs: phaseTimeoutMs,
      signal: null,
      timerSet,
      timerClear,
      phaseId: 'pre-lock-prep',
      timeoutCode: 'phase-timeout',
    });
    const snap = strictJsonSnapshot(rawPrep);
    if (!snap.ok) {
      prepFailure = {
        code: 'invalid-output',
        phase: 'pre-lock-prep',
        driver: 'prepareWindow',
        message: '驱动 prepareWindow 返回值不是严格 JSON 值（拒绝 getter/非有限数/undefined/循环/非普通对象）',
        details: { errors: snap.errors.slice(0, 12) },
      };
    } else if (!isPlainObject(snap.value)) {
      prepFailure = {
        code: 'invalid-output',
        phase: 'pre-lock-prep',
        driver: 'prepareWindow',
        message: `驱动 prepareWindow 必须返回普通对象 { manifest, environment, evidenceLayers, disclosure }（收到 ${describe(snap.value)}）`,
      };
    } else {
      prepSnapshot = snap.value;
      if (resolvePrepareBootPrewarm) {
        const extracted = extractBootPrewarmFromDisclosure(prepSnapshot.disclosure);
        if (extracted !== null) {
          const built = buildM1BootPrewarmDisclosure(extracted.raw, { source: 'prepare-disclosure' });
          if (!built.ok) {
            prepareBootPrewarmInvalid = built;
            const first = built.errors[0];
            prepFailure = {
              code: 'boot-prewarm-invalid',
              phase: 'pre-lock-prep',
              driver: 'prepareWindow',
              message: `prepareWindow disclosure.${extracted.field} 分项非法/缺项（fail-closed，不得伪造成 0）：${first ? `[${first.code}] ${first.message}` : 'invalid'}`,
              details: { errors: built.errors },
            };
          } else {
            prepareBootPrewarm = built;
          }
        }
      }
    }
  } catch (error) {
    prepFailure = describeGuardedFailure(error, { phaseId: 'pre-lock-prep', driverName: 'prepareWindow', timeoutCode: 'phase-timeout' });
  }
  if (prepFailure !== null) {
    const entry = {
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'pre-lock-prep',
      code: prepFailure.code,
      phase: prepFailure.phase,
      driver: prepFailure.driver,
      message: prepFailure.message,
    };
    if (prepFailure.driverCode) entry.driverCode = prepFailure.driverCode;
    if (prepFailure.details) entry.details = prepFailure.details;
    errors.push(entry);
    const prepFailurePlan = prepFailure.code === 'boot-prewarm-invalid' && prepareBootPrewarmInvalid !== null
      ? withPlanBootPrewarm(plan, prepareBootPrewarmInvalid)
      : plan;
    return makeRunResult(prepFailurePlan, {
      dryRun: false,
      executed: true,
      stage: 'pre-lock-prep',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      errors,
      warnings,
      notes: ['pre-lock-prep 在锁外失败：未探测/创建锁、未调用窗内驱动，fail-closed 返回结构化拒绝'],
    });
  }

  // ---- M443: prepareWindow disclosure.bootPrewarm（drivers/env 通道）----
  if (prepareBootPrewarm !== null) {
    resolvedBootPrewarm = prepareBootPrewarm;
    plan = withPlanBootPrewarm(plan, prepareBootPrewarm);
  }
  if (resolvedBootPrewarm && resolvedBootPrewarm.measured === true) {
    // docs/06 §2.4.3：bootPrewarmMs 写入报告 disclosure（outerMeta 严格快照保持原样）
    prepSnapshot = {
      ...prepSnapshot,
      disclosure: { ...prepSnapshot.disclosure, bootPrewarm: resolvedBootPrewarm },
    };
  }

  // ---- 2. lock protocol with the seven M1 in-window arms inside runInWindow ----
  const captured = {};
  let windowFailure = null;
  let windowArmsCompleted = false;

  const runInWindow = async (lockCtx) => {
    const signal = lockCtx && lockCtx.signal ? lockCtx.signal : null;
    const onAbort = () => {
      if (windowFailure === null) {
        windowFailure = {
          code: 'window-signal-aborted',
          phase: 'window',
          driver: null,
          message: '锁协议 ctx.signal 中止：窗内任务停止调度后续臂',
        };
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else if (typeof signal.addEventListener === 'function') {
        try { signal.addEventListener('abort', onAbort, { once: true }); } catch { /* ignore */ }
      }
    }
    try {
      if (signal && signal.aborted) {
        throw makeGuardedError('window-signal-aborted', '锁协议 ctx.signal 已中止，窗内任务不再启动');
      }
      for (const driverName of M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS) {
        const phaseId = M1_WINDOW_DRIVER_PHASE_MAP[driverName];
        if (signal && signal.aborted) {
          throw makeGuardedError('window-signal-aborted', `锁协议 ctx.signal 已中止，跳过阶段 ${phaseId}`);
        }
        const driverCtx = deepFreeze({
          windowId,
          phaseId,
          inWindow: true,
          timeoutMs: phaseTimeoutMs,
        });
        let raw;
        try {
          raw = await invokeGuarded(callerDrivers[driverName], [driverCtx], {
            timeoutMs: phaseTimeoutMs,
            signal,
            timerSet,
            timerClear,
            phaseId,
            timeoutCode: 'in-window-driver-timeout',
          });
        } catch (error) {
          const failure = describeGuardedFailure(error, {
            phaseId,
            driverName,
            timeoutCode: 'in-window-driver-timeout',
          });
          if (failure.code === 'driver-threw') failure.code = 'in-window-driver-threw';
          if (windowFailure === null) windowFailure = failure;
          throw error;
        }
        const snap = strictJsonSnapshot(raw);
        if (!snap.ok) {
          windowFailure = {
            code: 'in-window-driver-invalid-output',
            phase: phaseId,
            driver: driverName,
            message: `驱动 ${driverName} 返回值不是严格 JSON 值（拒绝 getter/非有限数/undefined/循环/非普通对象）`,
            details: { errors: snap.errors.slice(0, 12) },
          };
          throw makeGuardedError('in-window-driver-invalid-output', `驱动 ${driverName} 返回值不是严格 JSON 值`);
        }
        captured[driverName] = snap.value;
      }

      // windowOutcome: caller-supplied in-window facts (page errors / contexts /
      // functionalPass / sampleCounts / loadSamples / exit code). Missing
      // fields stay absent so M378 keeps them null (never fabricated).
      let rawOutcome;
      if (typeof windowOutcome === 'function') {
        const artifactsView = {
          coldMount: captured.runColdMountArm,
          hudL1: captured.runHudL1Arm,
          boxArm: captured.runBoxArm,
          vsChromeArm: captured.runVsChromeArm,
          irVsOldArm: captured.runIrVsOldArm,
          glDraw: captured.runGlDrawArm,
          scroll: captured.runScrollArm,
        };
        const info = deepFreeze({
          windowId,
          armOrder: [...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS],
          artifacts: cloneJsonValue(artifactsView),
        });
        try {
          rawOutcome = await invokeGuarded(windowOutcome, [lockCtx, info], {
            timeoutMs: phaseTimeoutMs,
            signal,
            timerSet,
            timerClear,
            phaseId: 'window-outcome',
            timeoutCode: 'in-window-outcome-timeout',
          });
        } catch (error) {
          if (windowFailure === null) {
            if (error && error.__m388Guarded === true) {
              windowFailure = describeGuardedFailure(error, {
                phaseId: 'window-outcome',
                driverName: 'windowOutcome',
                timeoutCode: 'in-window-outcome-timeout',
              });
            } else {
              windowFailure = {
                code: 'window-outcome-threw',
                phase: 'window-outcome',
                driver: null,
                driverCode: error && typeof error.code === 'string' && error.code.length > 0 ? error.code : null,
                message: `windowOutcome 函数抛错：${safeErrorMessage(error)}`,
              };
            }
          }
          throw error;
        }
      } else {
        rawOutcome = windowOutcome === undefined ? {} : windowOutcome;
      }
      const outcomeSnap = strictJsonSnapshot(rawOutcome);
      if (!outcomeSnap.ok || !isPlainObject(outcomeSnap.value)) {
        windowFailure = {
          code: 'window-outcome-invalid',
          phase: 'window-outcome',
          driver: null,
          message: 'windowOutcome 必须为严格 JSON 普通对象（缺失字段保持未上报，绝不补 0 伪造）',
          details: outcomeSnap.ok
            ? { errors: [{ code: 'invalid-type', path: '$', message: `windowOutcome 必须为普通对象（收到 ${describe(outcomeSnap.value)}）` }] }
            : { errors: outcomeSnap.errors.slice(0, 12) },
        };
        throw makeGuardedError('window-outcome-invalid', 'windowOutcome 必须为严格 JSON 普通对象');
      }
      const outcome = outcomeSnap.value;
      // Never inject `ok: true` / exit code 0: a missing scriptExitCode stays
      // absent so M378 records scriptExitCode=null (fail-closed) instead of a
      // runner-invented success exit code.
      windowArmsCompleted = true;
      return outcome;
    } catch (error) {
      if (windowFailure === null) {
        windowFailure = {
          code: error && typeof error.code === 'string' && error.code.length > 0 ? error.code : 'in-window-task-failed',
          phase: 'window',
          driver: null,
          message: safeErrorMessage(error),
        };
      }
      throw error;
    } finally {
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    }
  };

  const lockDriverOptions = { ...lockOptions };
  if (paths.teamDir) lockDriverOptions.teamDir = paths.teamDir;
  if (paths.lockPath) lockDriverOptions.lockPath = paths.lockPath;
  if (paths.slotsDir) lockDriverOptions.slotsDir = paths.slotsDir;
  lockDriverOptions.windowId = windowId;
  lockDriverOptions.runInWindow = runInWindow;

  let lockResult = null;
  let lockThrown = null;
  try {
    lockResult = await lockDriver(lockDriverOptions);
  } catch (error) {
    lockThrown = error;
  }
  if (lockThrown !== null) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'lock-protocol',
      code: 'lock-driver-threw',
      message: `锁协议驱动抛错：${safeErrorMessage(lockThrown)}`,
    });
    if (windowFailure !== null) errors.push(windowFailureToError(windowFailure));
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'lock-protocol',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      errors,
      warnings,
      notes: ['锁协议驱动抛错：未产出 outerMeta，fail-closed 返回结构化拒绝'],
    });
  }
  if (!isPlainObject(lockResult)) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'lock-protocol',
      code: 'lock-driver-invalid-result',
      message: `锁协议驱动返回值必须为普通对象（收到 ${describe(lockResult)}）`,
    });
    if (windowFailure !== null) errors.push(windowFailureToError(windowFailure));
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'lock-protocol',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      errors,
      warnings,
      notes: ['锁协议驱动返回值形状非法：fail-closed 返回结构化拒绝'],
    });
  }

  const lockProtocol = summarizeLockProtocol(lockResult);
  const outerMetaField = ownFieldSafe(lockResult, 'outerMeta');
  const outerMetaSnap = outerMetaField.present && !outerMetaField.unreadable
    ? strictJsonSnapshot(outerMetaField.value)
    : { ok: false, value: null, errors: [{ code: 'missing-field', path: 'outerMeta', message: '锁协议驱动结果缺少 outerMeta' }] };
  if (!outerMetaSnap.ok || !isPlainObject(outerMetaSnap.value)) {
    const entry = {
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'outer-meta',
      code: 'outer-meta-invalid',
      message: '锁协议驱动返回的 outerMeta 缺失或不是严格 JSON 普通对象（fail-closed，禁止伪造窗口元数据）',
    };
    entry.details = { errors: outerMetaSnap.ok
      ? [{ code: 'invalid-type', path: 'outerMeta', message: `outerMeta 必须为普通对象（收到 ${describe(outerMetaSnap.value)}）` }]
      : outerMetaSnap.errors.slice(0, 12) };
    errors.push(entry);
    if (windowFailure !== null) errors.push(windowFailureToError(windowFailure));
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'outer-meta',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      lockProtocol,
      errors,
      warnings,
      notes: ['outerMeta 缺失/非法：不调用 M369 编排器/装配/裁决，fail-closed 返回结构化拒绝'],
    });
  }

  const outerMeta = outerMetaSnap.value;

  // ---- 3. independent outerMeta verification + lock release evidence ----
  let verification;
  try {
    verification = verifyM1WindowOuterMeta(outerMeta);
  } catch (error) {
    verification = null;
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'outer-meta',
      code: 'outer-meta-verification-error',
      message: `verifyM1WindowOuterMeta 抛错：${safeErrorMessage(error)}`,
    });
  }

  const lockAborted = lockProtocol ? lockProtocol.aborted : null;
  const lockOkField = ownFieldSafe(lockResult, 'ok');
  const lockWindowValidField = ownFieldSafe(lockResult, 'windowValid');
  const lockOk = lockOkField.present && !lockOkField.unreadable && lockOkField.value === true;
  const lockWindowValid = lockWindowValidField.present && !lockWindowValidField.unreadable && lockWindowValidField.value === true;
  const lockCreatedByWrapper = outerMeta.lockCreatedByWrapper === true;
  const release = lockProtocol && isPlainObject(lockProtocol.release) ? lockProtocol.release : null;
  const releaseOkForOwnLock = lockCreatedByWrapper === false
    ? true
    : (release !== null
      && release.released === true
      && release.lockExistsAfterRelease === false
      && outerMeta.lockReleased === true
      && outerMeta.lockExistsAfterRelease === false);
  const releaseForeign = Boolean((release && release.foreignLock === true) || outerMeta.foreignLockDetected === true);

  if (lockAborted !== null) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'lock-protocol',
      code: lockAborted,
      message: lockProtocol.abortedMessage || `锁协议驱动中止：${lockAborted}`,
    });
  } else if (!lockOk || !lockWindowValid || !(lockProtocol && lockProtocol.ok === true && lockProtocol.windowValid === true)) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'lock-protocol',
      code: 'lock-protocol-window-invalid',
      message: '锁协议驱动未产出 windowValid=true 的干净窗（fail-closed）',
    });
  }
  if (windowFailure !== null) errors.push(windowFailureToError(windowFailure));
  if (lockCreatedByWrapper === true && releaseOkForOwnLock !== true) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'lock-protocol',
      code: 'lock-not-released',
      message: '锁由本 wrapper 创建但未按归属 rename 释放或释放后锁仍存在（fail-closed）',
    });
  }
  if (lockCreatedByWrapper === true && releaseForeign) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'lock-protocol',
      code: 'foreign-lock-detected',
      message: '检测到外来锁/锁归属不符（绝不 rename 外来锁；fail-closed）',
    });
  }
  if (outerMeta.windowValid !== true || outerMeta.exclusiveWindow !== true) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'outer-meta',
      code: 'outer-meta-window-claim-invalid',
      message: `outerMeta 必须自报 windowValid=true 且 exclusiveWindow=true（收到 windowValid=${describe(outerMeta.windowValid)}, exclusiveWindow=${describe(outerMeta.exclusiveWindow)}）`,
    });
  }
  if (verification !== null && verification.ok !== true) {
    for (const item of verification.errors) {
      const mapped = {
        source: typeof item.source === 'string' ? item.source : 'window-orchestrator',
        stage: 'outer-meta',
        code: typeof item.code === 'string' ? item.code : 'outer-meta-rejected',
        path: item.path,
        message: item.message,
      };
      if (Array.isArray(item.failedChecks)) mapped.details = { failedChecks: item.failedChecks.slice() };
      errors.push(mapped);
    }
  }

  const lockStageFailed = lockAborted !== null
    || !lockOk
    || !lockWindowValid
    || !(lockProtocol && lockProtocol.ok === true && lockProtocol.windowValid === true)
    || (lockCreatedByWrapper === true && releaseOkForOwnLock !== true)
    || (lockCreatedByWrapper === true && releaseForeign);
  const verifiedWindowValid = verification !== null
    && verification.ok === true
    && verification.windowValid === true
    && verification.exclusiveWindow === true
    && lockOk
    && lockWindowValid
    && lockAborted === null
    && outerMeta.windowValid === true
    && outerMeta.exclusiveWindow === true
    && releaseOkForOwnLock === true
    && !(lockCreatedByWrapper === true && releaseForeign);

  if (errors.length > 0 || verifiedWindowValid !== true) {
    if (errors.length === 0) {
      errors.push({
        source: M1_FORMAL_WINDOW_RUN_TOOL,
        stage: 'outer-meta',
        code: 'outer-meta-rejected',
        message: 'outerMeta 未通过正式单窗校验（fail-closed）',
      });
    }
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: lockStageFailed ? 'lock-protocol' : 'outer-meta',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      lockProtocol,
      outerMeta,
      outerMetaVerification: verification,
      errors,
      warnings,
      notes: ['锁协议/outerMeta 复核未通过：不调用 M369 编排器/装配/裁决，fail-closed 返回结构化拒绝（锁已由 M378 按归属释放）'],
    });
  }

  // ---- 4. full M369 orchestration on captured artifacts + real outerMeta ----
  const missingArtifacts = M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS.filter((name) => !hasOwn(captured, name));
  if (missingArtifacts.length > 0 || windowArmsCompleted !== true) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'orchestrator',
      code: 'missing-window-artifacts',
      message: `缺少窗内测量产物：${missingArtifacts.length > 0 ? missingArtifacts.join(', ') : 'windowOutcome'}（禁止用缺省值重放，fail-closed）`,
    });
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'orchestrator',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      lockProtocol,
      outerMeta,
      outerMetaVerification: verification,
      errors,
      warnings,
      notes: ['窗内测量产物不完整：拒绝以缺省值冒充测量结果，fail-closed'],
    });
  }

  const replayDrivers = {
    prepareWindow: () => cloneJsonValue(prepSnapshot),
    runColdMountArm: () => cloneJsonValue(captured.runColdMountArm),
    runHudL1Arm: () => cloneJsonValue(captured.runHudL1Arm),
    runBoxArm: () => cloneJsonValue(captured.runBoxArm),
    runVsChromeArm: () => cloneJsonValue(captured.runVsChromeArm),
    runIrVsOldArm: () => cloneJsonValue(captured.runIrVsOldArm),
    runGlDrawArm: () => cloneJsonValue(captured.runGlDrawArm),
    runScrollArm: () => cloneJsonValue(captured.runScrollArm),
    readOuterMeta: () => cloneJsonValue(outerMeta),
  };

  let orch = null;
  let orchThrown = null;
  try {
    orch = await runM1FormalWindow({
      dryRun: false,
      generatedAt: runGeneratedAt,
      windowId,
      phaseTimeoutMs,
      drivers: replayDrivers,
    });
  } catch (error) {
    orchThrown = error;
  }
  if (orchThrown !== null) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'orchestrator',
      code: 'orchestrator-threw',
      message: `runM1FormalWindow 抛错：${safeErrorMessage(orchThrown)}`,
    });
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'orchestrator',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      lockProtocol,
      outerMeta,
      outerMetaVerification: verification,
      errors,
      warnings,
      notes: ['M369 编排器抛错：fail-closed 返回结构化拒绝（未采信任何未完成产物）'],
    });
  }

  const orchSummary = summarizeOrchestrator(orch);
  if (!isPlainObject(orch) || orch.ok !== true || orch.executed !== true || orch.state?.status !== 'passed') {
    const mappedErrors = [];
    if (isPlainObject(orch) && Array.isArray(orch.errors)) {
      for (const e of orch.errors) {
        if (!isPlainObject(e)) continue;
        const entry = {
          source: M1_FORMAL_WINDOW_RUN_TOOL,
          stage: 'orchestrator',
          phase: typeof e.phase === 'string' ? e.phase : null,
          code: typeof e.code === 'string' ? e.code : 'orchestrator-failed',
          message: typeof e.message === 'string' ? e.message : 'M369 阶段失败',
        };
        if (e.details !== undefined) entry.details = e.details;
        mappedErrors.push(entry);
      }
    }
    errors.push(...mappedErrors);
    if (errors.length === 0) {
      errors.push({
        source: M1_FORMAL_WINDOW_RUN_TOOL,
        stage: 'orchestrator',
        code: 'orchestrator-failed',
        message: 'M369 编排器未完成全部 12 阶段（fail-closed）',
      });
    }
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'orchestrator',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      lockProtocol,
      outerMeta,
      outerMetaVerification: verification,
      orchestrator: orchSummary,
      errors,
      warnings,
      notes: ['M369 12 阶段未全部通过：bundle/report/verdict 一律置 null，fail-closed'],
    });
  }

  // ---- 5. cross-checks: M369 verification + report outerMeta consistency ----
  const orchVerification = orch.outerMetaVerification;
  let verificationConsistent = isPlainObject(orchVerification)
    && orchVerification.ok === verification.ok
    && orchVerification.windowValid === verification.windowValid
    && orchVerification.exclusiveWindow === verification.exclusiveWindow
    && orchVerification.structureOk === verification.structureOk
    && stableStringify(orchVerification.failedChecks) === stableStringify(verification.failedChecks)
    && Array.isArray(orchVerification.errors)
    && orchVerification.errors.length === verification.errors.length;
  let reportOuterMetaConsistent = isPlainObject(orch.report)
    && stableStringify(orch.report.outerMeta) === stableStringify(outerMeta);

  if (verificationConsistent !== true) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'outer-meta',
      code: 'outer-meta-verification-mismatch',
      message: 'runner 独立 verifyM1WindowOuterMeta 与 M369 outerMetaVerification 不一致（拒绝采信矛盾复核）',
    });
  }
  if (reportOuterMetaConsistent !== true) {
    errors.push({
      source: M1_FORMAL_WINDOW_RUN_TOOL,
      stage: 'outer-meta',
      code: 'outer-meta-report-mismatch',
      message: 'M369 producer report.outerMeta 与 M378 锁协议 outerMeta 不一致（拒绝矛盾窗口证据）',
    });
  }
  if (errors.length > 0) {
    return makeRunResult(plan, {
      dryRun: false,
      executed: true,
      stage: 'outer-meta',
      ok: false,
      windowValid: false,
      formalPass: false,
      overallPass: false,
      exitCode: M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
      generatedAt: runGeneratedAt,
      preLockPrep: true,
      lockProtocol,
      outerMeta,
      outerMetaVerification: verification,
      orchestrator: orchSummary,
      errors,
      warnings,
      notes: ['outerMeta 复核一致性交叉核对失败：bundle/report/verdict 一律置 null，fail-closed'],
    });
  }

  const formalPass = orch.formalPass === true && orch.overallPass === true;
  const allWarnings = warnings.concat(Array.isArray(orch.warnings) ? orch.warnings.slice() : []);
  return makeRunResult(plan, {
    dryRun: false,
    executed: true,
    stage: 'completed',
    ok: true,
    windowValid: true,
    formalPass,
    overallPass: orch.overallPass === true,
    exitCode: formalPass ? M1_FORMAL_WINDOW_RUN_EXIT_CODES.PASS : M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL,
    generatedAt: runGeneratedAt,
    preLockPrep: true,
    lockProtocol,
    outerMeta,
    outerMetaVerification: verification,
    orchestrator: orchSummary,
    bundle: orch.bundle,
    report: orch.report,
    verdict: orch.verdict,
    verdictCrossCheck: orch.verdictCrossCheck === undefined ? null : orch.verdictCrossCheck,
    errors: [],
    warnings: allWarnings,
    notes: [
      '窗口有效、outerMeta 经 verifyM1WindowOuterMeta 复核、M369 12 阶段全部通过并产出 bundle/report/verdict；ok 仅表示流程完成，最终硬门裁定见 formalPass/verdict（合成夹具非实测）',
    ],
  });
}

// ---------------------------------------------------------------------------
// CLI (exit 0/1/2; default no file writes; reports/ refused unless explicit)
// ---------------------------------------------------------------------------

export const USAGE = `usage: node tools/m1/formal-window-run.mjs [options]

纯 Node M1 正式窗单一入口（M378 锁协议驱动 + M369 M1 12 阶段编排器；不启动浏览器）：
  --run                         执行模式（默认 dry-run：只输出计划，不调驱动、不探测/创建锁、不写盘）
  --dry-run                     显式 dry-run（与 --run 互斥；默认）
  --window-id <id>              窗口 id（默认 ${M1_WINDOW_DEFAULT_WINDOW_ID}）
  --generated-at <iso>          generatedAt（省略时按注入时钟/当前时间）
  --phase-timeout-ms <ms>       单阶段时间预算（默认 ${M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS}）
  --team-dir <dir>              显式团队目录（run 模式必需：teamDir 或 --lock-path + --slots-dir；绝不默认解析真实 .team/）
  --lock-path <path>            显式 chrome.lock 路径
  --slots-dir <path>            显式 slots 目录
  --owner <name>                lock owner
  --task <name>                 lock task
  --probe-baseline <n>          冻结探针基线（run 模式必需，正有限数值）
  --in-window-timeout-ms <ms>   窗内任务超时（传入 M378 inWindowTimeoutMs，0 表示关闭）
  --drivers-module <path>       驱动模块（ESM：导出 runnerInput = { drivers | driverDeps, windowOutcome? } 或 default 同形对象/函数）
  --out <path|->                结果 JSON 输出（默认 - 到 stdout；reports/ 路径默认拒绝）
  --report-out <path>           额外写出 M1 正式门报告 JSON（仅 --run 且报告产出时；reports/ 默认拒绝）
  --verdict-out <path>          额外写出 M1 evaluator 裁决 JSON（仅 --run 且报告产出时；reports/ 默认拒绝）
  --allow-reports-write         显式允许写入 reports/ 目录（默认拒绝）
  --help, -h                    显示本帮助

退出码：0=dry-run 计划有效，或正式窗完整完成且 formalPass=true；1=已执行但锁协议/outerMeta/编排/硬门未通过（fail-closed）；2=用法/配置/preflight 错误或拒绝写 reports/（未触碰任何锁）。`;

const CLI_VALUE_FLAGS = Object.freeze({
  '--window-id': 'windowId',
  '--generated-at': 'generatedAt',
  '--phase-timeout-ms': 'phaseTimeoutMs',
  '--team-dir': 'teamDir',
  '--lock-path': 'lockPath',
  '--slots-dir': 'slotsDir',
  '--owner': 'owner',
  '--task': 'task',
  '--probe-baseline': 'probeBaseline',
  '--in-window-timeout-ms': 'inWindowTimeoutMs',
  '--drivers-module': 'driversModule',
  '--out': 'outPath',
  '--report-out': 'reportOutPath',
  '--verdict-out': 'verdictOutPath',
});

function takeValue(token, next) {
  if (next === undefined || next.startsWith('--')) throw new Error(`${token} requires a value`);
  return next;
}

function parseFiniteNumberFlag(flag, raw, { integer = false, positive = false, nonNegative = false } = {}) {
  if (!/^-?\d+(\.\d+)?$/.test(raw)) throw new Error(`${flag} 必须为数值（收到 ${raw}）`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${flag} 必须为有限数值（收到 ${raw}）`);
  if (integer && !Number.isInteger(value)) throw new Error(`${flag} 必须为整数（收到 ${raw}）`);
  if (positive && !(value > 0)) throw new Error(`${flag} 必须 > 0（收到 ${raw}）`);
  if (nonNegative && !(value >= 0)) throw new Error(`${flag} 必须 >= 0（收到 ${raw}）`);
  return value;
}

export function parseCliArgs(argv) {
  const args = {
    run: false,
    dryRunFlag: false,
    windowId: null,
    generatedAt: null,
    phaseTimeoutMs: null,
    teamDir: null,
    lockPath: null,
    slotsDir: null,
    owner: null,
    task: null,
    probeBaseline: null,
    inWindowTimeoutMs: null,
    driversModule: null,
    outPath: null,
    reportOutPath: null,
    verdictOutPath: null,
    allowReportsWrite: false,
    help: false,
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--run') {
      if (seen.has(token)) throw new Error(`${token} 重复提供`);
      seen.add(token);
      args.run = true;
    } else if (token === '--dry-run') {
      if (seen.has(token)) throw new Error(`${token} 重复提供`);
      seen.add(token);
      args.dryRunFlag = true;
    } else if (token === '--allow-reports-write') {
      if (seen.has(token)) throw new Error(`${token} 重复提供`);
      seen.add(token);
      args.allowReportsWrite = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (hasOwn(CLI_VALUE_FLAGS, token)) {
      if (seen.has(token)) throw new Error(`${token} 重复提供（同一参数只允许出现一次）`);
      seen.add(token);
      const raw = takeValue(token, argv[i + 1]);
      i += 1;
      if (token === '--phase-timeout-ms') {
        args.phaseTimeoutMs = parseFiniteNumberFlag(token, raw, { integer: true, positive: true });
      } else if (token === '--probe-baseline') {
        args.probeBaseline = parseFiniteNumberFlag(token, raw, { positive: true });
      } else if (token === '--in-window-timeout-ms') {
        args.inWindowTimeoutMs = parseFiniteNumberFlag(token, raw, { integer: true, nonNegative: true });
      } else {
        args[CLI_VALUE_FLAGS[token]] = raw;
      }
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (args.run && args.dryRunFlag) throw new Error('--run 与 --dry-run 互斥（只能选择其一）');
  return args;
}

function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function hasReportsSegment(resolvedPath) {
  return resolvedPath
    .split(/[\\/]+/)
    .some((segment) => segment.toLowerCase() === 'reports');
}

function pathComparisonKey(resolvedPath) {
  // Case-insensitive on every platform: Windows path guards must be
  // case-insensitive (M370) and Linux CI must exercise the same guard.
  return resolvedPath.toLowerCase();
}

export function checkWritableTarget(targetPath, {
  cwd = process.cwd(),
  label = '--out',
  inputPaths = [],
  allowReportsWrite = false,
  auditDir = AUDIT_DIR,
} = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    return { ok: false, message: `${label} 路径不能为空` };
  }
  const resolved = path.resolve(cwd, targetPath);
  const reportsDir = path.resolve(auditDir, 'reports');
  if (!allowReportsWrite && (isInsideDir(reportsDir, resolved) || hasReportsSegment(resolved))) {
    return {
      ok: false,
      code: 'reports-write-refused',
      resolved,
      message: `${label} 指向 reports/（${resolved}）：默认拒绝写入 reports/，如确需写入请显式传 --allow-reports-write`,
    };
  }
  const key = pathComparisonKey(resolved);
  for (const inputPath of inputPaths) {
    if (typeof inputPath !== 'string' || inputPath.length === 0 || inputPath === '-') continue;
    const inputResolved = path.resolve(cwd, inputPath);
    if (pathComparisonKey(inputResolved) === key) {
      return {
        ok: false,
        code: 'overwrite-input-refused',
        resolved,
        message: `${label} 指向输入文件（${resolved}）：拒绝覆盖输入（大小写不敏感比较）`,
      };
    }
  }
  return { ok: true, resolved };
}

function planCliOutputs(args, { cwd, auditDir, inputPaths }) {
  const outTarget = args.outPath === null ? '-' : args.outPath;
  const fileTargets = [];
  if (outTarget !== '-') fileTargets.push({ key: 'out', label: '--out', targetPath: outTarget });
  if (args.reportOutPath !== null) {
    if (args.reportOutPath === '-') return { ok: false, message: '--report-out 只支持文件路径（不支持 - 到 stdout）' };
    fileTargets.push({ key: 'report', label: '--report-out', targetPath: args.reportOutPath });
  }
  if (args.verdictOutPath !== null) {
    if (args.verdictOutPath === '-') return { ok: false, message: '--verdict-out 只支持文件路径（不支持 - 到 stdout）' };
    fileTargets.push({ key: 'verdict', label: '--verdict-out', targetPath: args.verdictOutPath });
  }
  const planned = {};
  const seen = new Map();
  for (const item of fileTargets) {
    const guard = checkWritableTarget(item.targetPath, {
      cwd,
      label: item.label,
      inputPaths,
      allowReportsWrite: args.allowReportsWrite,
      auditDir,
    });
    if (!guard.ok) return { ok: false, message: guard.message, code: guard.code };
    const key = pathComparisonKey(guard.resolved);
    if (seen.has(key)) {
      return { ok: false, message: `${item.label} 与 ${seen.get(key)} 指向同一文件（${guard.resolved}）` };
    }
    seen.set(key, item.label);
    planned[item.key] = { kind: 'file', label: item.label, resolvedPath: guard.resolved };
  }
  if (planned.out === undefined) planned.out = { kind: 'stdout' };
  if (planned.report === undefined) planned.report = null;
  if (planned.verdict === undefined) planned.verdict = null;
  return { ok: true, targets: planned };
}

async function extractRunnerInput(mod) {
  if (mod === null || (typeof mod !== 'object' && typeof mod !== 'function')) {
    throw new Error('驱动模块必须导出对象');
  }
  let input;
  if (hasOwn(mod, 'runnerInput') && mod.runnerInput !== undefined) input = mod.runnerInput;
  else if (hasOwn(mod, 'default') && mod.default !== undefined) input = mod.default;
  else if (hasOwn(mod, 'drivers') || hasOwn(mod, 'driverDeps') || hasOwn(mod, 'windowOutcome')) {
    input = {};
    if (hasOwn(mod, 'drivers')) input.drivers = mod.drivers;
    if (hasOwn(mod, 'driverDeps')) input.driverDeps = mod.driverDeps;
    if (hasOwn(mod, 'windowOutcome')) input.windowOutcome = mod.windowOutcome;
  } else {
    throw new Error('驱动模块必须导出 runnerInput / default（{ drivers | driverDeps, windowOutcome? }）或同名顶层导出');
  }
  if (typeof input === 'function') input = await input();
  if (!isPlainObject(input)) throw new Error('runnerInput 必须为普通对象（{ drivers | driverDeps, windowOutcome? }）');
  const allowed = ['drivers', 'driverDeps', 'windowOutcome'];
  const picked = {};
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(`runnerInput 未知字段 ${key}（只接受 ${allowed.join(', ')}）`);
    if (input[key] !== undefined) picked[key] = input[key];
  }
  return picked;
}

function writeOutputFile(resolvedPath, content) {
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, content, 'utf8');
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  const auditDir = io.auditDir || AUDIT_DIR;

  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    stderr.write(`error: ${error.message}\n${USAGE}\n`);
    return M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return M1_FORMAL_WINDOW_RUN_EXIT_CODES.PASS;
  }
  if (!args.run && (args.reportOutPath !== null || args.verdictOutPath !== null)) {
    stderr.write('error: --report-out/--verdict-out 仅在 --run 模式有效（dry-run 不产出报告/裁决）\n');
    return M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR;
  }

  const driversModuleResolved = args.driversModule === null ? null : path.resolve(cwd, args.driversModule);
  const outputPlan = planCliOutputs(args, {
    cwd,
    auditDir,
    inputPaths: driversModuleResolved === null ? [] : [driversModuleResolved],
  });
  if (!outputPlan.ok) {
    stderr.write(`error: ${outputPlan.message}\n`);
    return M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR;
  }

  // Assemble runner options from flags + optional io injections (tests).
  const runnerOptions = { dryRun: !args.run };
  if (args.windowId !== null) runnerOptions.windowId = args.windowId;
  if (args.generatedAt !== null) runnerOptions.generatedAt = args.generatedAt;
  if (args.phaseTimeoutMs !== null) runnerOptions.phaseTimeoutMs = args.phaseTimeoutMs;
  if (args.teamDir !== null) runnerOptions.teamDir = args.teamDir;
  if (args.lockPath !== null) runnerOptions.lockPath = args.lockPath;
  if (args.slotsDir !== null) runnerOptions.slotsDir = args.slotsDir;

  const lock = isPlainObject(io.lock) ? { ...io.lock } : {};
  if (args.teamDir !== null) delete lock.teamDir;
  if (args.lockPath !== null) delete lock.lockPath;
  if (args.slotsDir !== null) delete lock.slotsDir;
  if (args.owner !== null) lock.owner = args.owner;
  if (args.task !== null) lock.task = args.task;
  if (args.probeBaseline !== null) lock.probeBaseline = args.probeBaseline;
  if (args.inWindowTimeoutMs !== null) lock.inWindowTimeoutMs = args.inWindowTimeoutMs;
  if (Object.keys(lock).length > 0) runnerOptions.lock = lock;

  let moduleInput = null;
  if (args.driversModule !== null && !hasOwn(io, 'drivers') && !hasOwn(io, 'driverDeps')) {
    let mod;
    try {
      if (typeof io.importModule === 'function') {
        mod = await io.importModule(driversModuleResolved, pathToFileURL(driversModuleResolved).href);
      } else {
        mod = await import(pathToFileURL(driversModuleResolved).href);
      }
    } catch (error) {
      stderr.write(`error: 无法加载驱动模块 ${args.driversModule}: ${safeErrorMessage(error)}\n`);
      return M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR;
    }
    try {
      moduleInput = await extractRunnerInput(mod);
    } catch (error) {
      stderr.write(`error: 驱动模块输出非法：${error.message}\n`);
      return M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR;
    }
  }
  if (moduleInput !== null) {
    if (moduleInput.drivers !== undefined) runnerOptions.drivers = moduleInput.drivers;
    if (moduleInput.driverDeps !== undefined) runnerOptions.driverDeps = moduleInput.driverDeps;
    if (moduleInput.windowOutcome !== undefined) runnerOptions.windowOutcome = moduleInput.windowOutcome;
  }
  if (hasOwn(io, 'drivers') && io.drivers !== undefined) runnerOptions.drivers = io.drivers;
  if (hasOwn(io, 'driverDeps') && io.driverDeps !== undefined) runnerOptions.driverDeps = io.driverDeps;
  if (hasOwn(io, 'windowOutcome') && io.windowOutcome !== undefined) runnerOptions.windowOutcome = io.windowOutcome;

  let result;
  try {
    result = await runM1FormalWindowRunner(runnerOptions);
  } catch (error) {
    stderr.write(`error: runner 内部异常：${safeErrorMessage(error)}\n`);
    return M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL;
  }

  const resultJson = `${JSON.stringify(result, null, 2)}\n`;
  try {
    if (outputPlan.targets.out.kind === 'stdout') stdout.write(resultJson);
    else writeOutputFile(outputPlan.targets.out.resolvedPath, resultJson);
    if (outputPlan.targets.report !== null) {
      if (isPlainObject(result.report)) {
        writeOutputFile(outputPlan.targets.report.resolvedPath, `${JSON.stringify(result.report, null, 2)}\n`);
      } else {
        stderr.write('note: 无 report 产出（fail-closed），跳过 --report-out 写入\n');
      }
    }
    if (outputPlan.targets.verdict !== null) {
      if (isPlainObject(result.verdict)) {
        writeOutputFile(outputPlan.targets.verdict.resolvedPath, `${JSON.stringify(result.verdict, null, 2)}\n`);
      } else {
        stderr.write('note: 无 verdict 产出（fail-closed），跳过 --verdict-out 写入\n');
      }
    }
  } catch (error) {
    stderr.write(`error: 写输出失败：${safeErrorMessage(error)}\n`);
    return M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR;
  }

  stderr.write(`result: dryRun=${result.dryRun === true} stage=${result.stage} ok=${result.ok === true} windowValid=${result.windowValid === true} formalPass=${result.formalPass === true} exit=${result.exitCode}\n`);
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    for (const err of result.errors.slice(0, 8)) {
      stderr.write(`error[${err.code}] ${err.message}\n`);
    }
    if (result.errors.length > 8) stderr.write(`... ${result.errors.length - 8} more error(s)\n`);
  }

  const exitCode = result.exitCode;
  if (exitCode === M1_FORMAL_WINDOW_RUN_EXIT_CODES.PASS
    || exitCode === M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL
    || exitCode === M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR) {
    return exitCode;
  }
  return M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL;
}

export const M1_FORMAL_WINDOW_RUN = Object.freeze({
  schemaVersion: M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  kind: M1_FORMAL_WINDOW_RUN_KIND,
  tool: M1_FORMAL_WINDOW_RUN_TOOL,
  exitCodes: M1_FORMAL_WINDOW_RUN_EXIT_CODES,
  defaults: M1_FORMAL_WINDOW_RUN_DEFAULTS,
  phases: M1_WINDOW_PHASE_IDS,
  inWindowPhaseIds: M1_WINDOW_IN_WINDOW_PHASE_IDS,
  driverNames: M1_WINDOW_DRIVER_NAMES,
  driverPhaseMap: M1_WINDOW_DRIVER_PHASE_MAP,
  callerDrivers: M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS,
  boundDrivers: M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS,
  inWindowDrivers: M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS,
  lockSteps: M1_FORMAL_WINDOW_RUN_LOCK_STEPS,
  lockedOuterMetaFields: M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
  bootPrewarm: Object.freeze({
    schemaVersion: M1_BOOT_PREWARM_SCHEMA_VERSION,
    kind: M1_BOOT_PREWARM_KIND,
    treeKey: M1_BOOT_PREWARM_TREE_KEY,
    timingKeys: M1_BOOT_PREWARM_TIMING_KEYS,
    errorCodes: M1_BOOT_PREWARM_ERROR_CODES,
    kernelWarmupSchemaVersion: M1_BOOT_PREWARM_KERNEL_WARMUP_SCHEMA_VERSION,
  }),
  lockDriver: Object.freeze({
    tool: FORMAL_WINDOW_LOCK_DRIVER_TOOL,
    schemaVersion: FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
    exitCodes: FORMAL_WINDOW_LOCK_EXIT_CODES,
    defaults: FORMAL_WINDOW_LOCK_DEFAULTS,
  }),
  orchestrator: Object.freeze({
    schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M1_WINDOW_ORCHESTRATOR_KIND,
  }),
});

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`error: ${safeErrorMessage(error)}\n`);
    process.exitCode = M1_FORMAL_WINDOW_RUN_EXIT_CODES.FAIL;
  });
}

export default runM1FormalWindowRunner;
