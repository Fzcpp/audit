// M369: M1 formal single-window run orchestrator (audit-m1-window-orchestrator/1).
//
// Why this module exists (M334 survey G5/G2 + S5 / M360 M2 precedent):
//   The formal M1 gate must be measured in ONE clean window: pre-lock prep
//   (formal env manifest + companions) -> in-window measurement arms coldMount /
//   hudL1 / box / vsChrome (official-golden) / irVsOld / glDraw / scroll ->
//   post-window outerMeta (evaluateCleanWindow recheck + self-report conflict +
//   27-field shape) -> M347 assembleM1FormalMeasurementBundle -> M1 producer
//   (audit-m1-formal-gate-report/1) -> M1 evaluator independent re-check with a
//   producer verdict cross-check. The arm modules and the M347 producer/evaluator
//   chain exist; this module wires the phase order, the single-window outerMeta
//   binding, the state machine and the fail-closed structured report.
//
// What this module is / is not
// ----------------------------
//   - Pure JS, browser-safe: no node:* imports, no DOM access, no file writes,
//     no browser launch, no reports/ writes, no lock/slot handling. Everything
//     time/browser/host specific is injected by the caller:
//       drivers: {
//         prepareWindow,      // pre-lock prep (outside the window): return
//                             // { manifest, environment, evidenceLayers,
//                             //   disclosure } (formal env manifest + companions)
//         runColdMountArm,    // [window] coldMount measurement section
//                             // (frameMs / rowT / wallToSettled / syncMs)
//         runHudL1Arm,        // [window] hudL1 measurement section
//                             // (kernelStep / measureText / slotJsMs)
//         runBoxArm,          // [window] raw box arm (Chrome DOM boxes,
//                             // source='chrome-dom-boxes', DPR1+DPR2)
//         runVsChromeArm,     // [window] raw vsChrome arm (official-golden
//                             // corpus provenance, DPR1+DPR2)
//         runIrVsOldArm,      // [window] raw irVsOld arm (old-pipeline, settled)
//         runGlDrawArm,       // [window] glDraw section (4 measured tiers,
//                             // counting.threeExcluded=true)
//         runScrollArm,       // [window] scroll section (live/prebaked drawMsMean
//                             // + gpuMs + frameIntervalP95)
//         readOuterMeta,      // after the window: return the raw outerMeta
//                             // written by the outer wrapper
//       }
//     Each driver receives the frozen context
//       { windowId, phaseId, inWindow, timeoutMs }.
//   - The orchestrator never fabricates window evidence or measurements.
//     Every driver output is snapshotted once with a strict JSON clone
//     (non-plain objects, getters that throw, NaN/Infinity, undefined, cycles,
//     dangerous keys, sparse arrays are invalid output) and then validated:
//     missing drivers, throwing drivers, per-phase timeout, missing/malformed
//     arms, invalid outerMeta, self-report conflicts and cross-window /
//     cross-environment mismatches all fail the phase and fail closed (no
//     bundle, no report, no verdict, overallPass=false). No phase can be
//     skipped, repeated or continued after a failure.
//   - Hard gates stay locked: threshold / window-policy options are rejected
//     (and so are driver-supplied thresholds / window claims), and the arms are
//     assembled without any caller threshold overrides. The output decision is
//     always the live M1 evaluator verdict; a probe of the producer's embedded
//     verdict is cross-checked against an independent evaluator call.
//
// Phase order (strict):
//   0 pre-lock-prep      prepareWindow     outside the lock: formal manifest
//                                          + environment/evidenceLayers/disclosure
//   1 cold-mount         runColdMountArm   [window] coldMount section
//   2 hud-l1             runHudL1Arm       [window] hudL1 section
//   3 box                runBoxArm         [window] raw box arm (Chrome DOM boxes)
//   4 vs-chrome          runVsChromeArm    [window] raw vsChrome arm (official-golden)
//   5 ir-vs-old          runIrVsOldArm     [window] raw irVsOld arm (old-pipeline)
//   6 gl-draw            runGlDrawArm      [window] glDraw section (4 tiers)
//   7 scroll             runScrollArm      [window] scroll section
//   8 outer-meta         readOuterMeta     evaluateCleanWindow + self-report
//                                          conflict + 27-field outerMeta shape
//   9 bundle-assembly    (internal)        M347 assembleM1FormalMeasurementBundle
//   10 producer          (internal)        M1 produceM1FormalGateReport
//   11 evaluator         (internal)        M1 evaluateM1FormalGateReport +
//                                          producer verdict cross-check
//
// Entry points:
//   buildM1WindowPlan(options)        deterministic plan; never invokes a driver
//   createM1WindowStateMachine(plan)  strict phase state machine
//   runM1FormalWindow(options)        defaults to dry-run (plan only, no driver
//                                     invoked); dryRun:false executes the
//                                     injected drivers
//   verifyM1WindowOuterMeta(outerMeta) pure outerMeta verification summary
//
// Output: deeply frozen structured report. In executed mode `ok` is true only
// when every phase passed (the formal decision lives in `verdict.formalPass` /
// `formalPass` / `overallPass`); a failed run returns bundle/report/verdict
// null. Dry-run returns the plan only (executed=false, overallPass=false).

import { M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import { validateM1FormalEnvManifest } from './formal-env-manifest.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from './formal-gate-schema.mjs';
import { assembleM1FormalMeasurementBundle } from './formal-bundle-assembly.mjs';
import { produceM1FormalGateReport } from './formal-gate-producer.mjs';
import { evaluateM1FormalGateReport } from './formal-gate-evaluator.mjs';

export const M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION = 'audit-m1-window-orchestrator/1';
export const M1_WINDOW_ORCHESTRATOR_KIND = 'audit-m1-window-orchestrator';
export const M1_WINDOW_PLAN_SCHEMA_VERSION = 'audit-m1-window-plan/1';
export const M1_WINDOW_PLAN_KIND = 'audit-m1-window-plan';
export const M1_WINDOW_STATE_SCHEMA_VERSION = 'audit-m1-window-state/1';
export const M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS = 300000;
export const M1_WINDOW_DEFAULT_WINDOW_ID = 'm1-formal-window';

const RAW_PHASES = [
  {
    id: 'pre-lock-prep',
    order: 0,
    group: 'pre-window',
    inWindow: false,
    driver: 'prepareWindow',
    dependsOn: [],
    output: 'manifest (formal env) + companions: environment / evidenceLayers / disclosure',
    description: '预锁准备（锁外）：由调用方驱动在锁外构建 bundle/夹具并产出正式环境 manifest 与伴生披露（不得携带窗口/阈值/臂数据）',
  },
  {
    id: 'cold-mount',
    order: 1,
    group: 'window',
    inWindow: true,
    driver: 'runColdMountArm',
    dependsOn: ['pre-lock-prep'],
    output: 'coldMount section (frameMs / rowT / wallToSettled / syncMs)',
    description: '窗内冷挂载臂：mountIR 1 deckShell + 22 cardTile + 1 battleHud + 5 handCard（DPR1+DPR2 实测）',
  },
  {
    id: 'hud-l1',
    order: 2,
    group: 'window',
    inWindow: true,
    driver: 'runHudL1Arm',
    dependsOn: ['cold-mount'],
    output: 'hudL1 section (kernelStep / measureText / slotJsMs)',
    description: '窗内 HUD L1 臂：600-update burst 的 kernelStep / measureText 计数与单槽 JS 耗时分布',
  },
  {
    id: 'box',
    order: 3,
    group: 'window',
    inWindow: true,
    driver: 'runBoxArm',
    dependsOn: ['hud-l1'],
    output: 'raw box arm (source=chrome-dom-boxes, environment, perDpr DPR1+DPR2)',
    description: '窗内 Chrome DOM 盒对拍臂：真实 Chrome getBoundingClientRect 盒测量（公式自洽盒拒绝）',
  },
  {
    id: 'vs-chrome',
    order: 4,
    group: 'window',
    inWindow: true,
    driver: 'runVsChromeArm',
    dependsOn: ['box'],
    output: 'raw vsChrome arm (goldenProvenance=official-chrome, goldenKind=official-golden, goldenEnvironment, perDpr DPR1+DPR2)',
    description: '窗内官方 golden 像素臂：只接受 official-golden 黄金语料（dom-mirror 合成参考证据拒绝）',
  },
  {
    id: 'ir-vs-old',
    order: 5,
    group: 'window',
    inWindow: true,
    driver: 'runIrVsOldArm',
    dependsOn: ['vs-chrome'],
    output: 'raw irVsOld arm (arm=old-pipeline, settled=true, environment, perDpr DPR1+DPR2)',
    description: '窗内旧管线同引擎对拍臂：停稳帧 deltaGt4 / maxDelta（未停稳/L1 自洽臂拒绝）',
  },
  {
    id: 'gl-draw',
    order: 6,
    group: 'window',
    inWindow: true,
    driver: 'runGlDrawArm',
    dependsOn: ['ir-vs-old'],
    output: 'glDraw section (battleNoBackdrop / battleTwoBackdrops / scrollPrebakedBackdrop / scrollLiveBackdrop + counting)',
    description: '窗内 GL draw 臂：四档真游戏 uiPass 归属计数（not-measured null 不完整臂拒绝；计数须显式剔除 Three）',
  },
  {
    id: 'scroll',
    order: 7,
    group: 'window',
    inWindow: true,
    driver: 'runScrollArm',
    dependsOn: ['gl-draw'],
    output: 'scroll section (liveBackdrop / prebakedBackdrop drawMsMean + gpuMs + frameIntervalP95)',
    description: '窗内滚动臂：实时/预烘 backdrop 分档 drawMsMean、gpuMs 与帧间隔 p95（not-measured null 拒绝）',
  },
  {
    id: 'outer-meta',
    order: 8,
    group: 'post-window',
    inWindow: false,
    driver: 'readOuterMeta',
    dependsOn: ['scroll'],
    output: 'verified outerMeta (evaluateCleanWindow recheck + self-report conflict + 27-field shape)',
    description: '窗后 outerMeta 读取/校验：evaluateCleanWindow 现场复核 + 自报冲突拒绝 + 27 字段形状（同窗绑定）',
  },
  {
    id: 'bundle-assembly',
    order: 9,
    group: 'assembly',
    inWindow: false,
    driver: null,
    dependsOn: ['pre-lock-prep', 'cold-mount', 'hud-l1', 'box', 'vs-chrome', 'ir-vs-old', 'gl-draw', 'scroll', 'outer-meta'],
    output: 'audit-m1-measurement-bundle/1',
    description: 'M347 装配：audit-m1-measurement-bundle/1（七测量段 + 三伴生输入 + 正式 manifest + 本窗 outerMeta）',
  },
  {
    id: 'producer',
    order: 10,
    group: 'assembly',
    inWindow: false,
    driver: null,
    dependsOn: ['bundle-assembly'],
    output: 'audit-m1-formal-gate-report/1 + schema + producer verdict',
    description: 'M1 producer：生成 audit-m1-formal-gate-report/1（现场复核 outerMeta 干净窗，不自报采信）',
  },
  {
    id: 'evaluator',
    order: 11,
    group: 'decision',
    inWindow: false,
    driver: null,
    dependsOn: ['producer'],
    output: 'audit-m1-formal-gate-verdict/1 (17 gates live adjudication + producer verdict cross-check)',
    description: 'M1 evaluator：独立现场裁决 17 门并与 producer 内嵌 verdict 交叉核对（不一致 fail-closed）',
  },
];

export const M1_WINDOW_PHASES = Object.freeze(RAW_PHASES.map((phase) => Object.freeze({
  ...phase,
  dependsOn: Object.freeze(phase.dependsOn.slice()),
})));

export const M1_WINDOW_PHASE_IDS = Object.freeze(M1_WINDOW_PHASES.map((phase) => phase.id));
export const M1_WINDOW_DRIVER_NAMES = Object.freeze(M1_WINDOW_PHASES
  .filter((phase) => typeof phase.driver === 'string')
  .map((phase) => phase.driver));
export const M1_WINDOW_DRIVER_PHASE_MAP = Object.freeze(M1_WINDOW_PHASES.reduce((acc, phase) => {
  if (typeof phase.driver === 'string') acc[phase.driver] = phase.id;
  return acc;
}, {}));
export const M1_WINDOW_IN_WINDOW_PHASE_IDS = Object.freeze(M1_WINDOW_PHASES
  .filter((phase) => phase.inWindow === true)
  .map((phase) => phase.id));

const LOCKED_THRESHOLDS_VIEW = deepFreeze({
  coldMountFrameMs: M1_THRESHOLDS.coldMountFrameMs,
  hudL1: {
    kernelStep: M1_THRESHOLDS.hudL1.kernelStep,
    measureText: M1_THRESHOLDS.hudL1.measureText,
    slotJsMs: M1_THRESHOLDS.hudL1.slotJsMs,
  },
  box: M1_THRESHOLDS.box,
  vsChrome: {
    paint: M1_THRESHOLDS.vsChrome.paint,
    blob: M1_THRESHOLDS.vsChrome.blob,
    inkMass: M1_THRESHOLDS.vsChrome.inkMass,
    ink: M1_THRESHOLDS.vsChrome.ink,
  },
  irVsOld: {
    deltaGt4: M1_THRESHOLDS.irVsOld.deltaGt4,
    maxDelta: M1_THRESHOLDS.irVsOld.maxDelta,
  },
  glDraw: {
    battleNoBackdrop: M1_THRESHOLDS.glDraw.battleNoBackdrop,
    battleTwoBackdrops: M1_THRESHOLDS.glDraw.battleTwoBackdrops,
    scrollPrebakedBackdrop: M1_THRESHOLDS.glDraw.scrollPrebakedBackdrop,
    scrollLiveBackdrop: M1_THRESHOLDS.glDraw.scrollLiveBackdrop,
  },
  scrollDrawMsMean: {
    liveBackdrop: M1_THRESHOLDS.scrollDrawMsMean.liveBackdrop,
    prebakedBackdrop: M1_THRESHOLDS.scrollDrawMsMean.prebakedBackdrop,
  },
});

const ALLOWED_OPTION_KEYS = Object.freeze(['drivers', 'windowId', 'phaseTimeoutMs', 'generatedAt', 'dryRun']);
const FORBIDDEN_OPTION_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'outerMeta',
  'bundle', 'report', 'approvals',
]);
const PREP_ALLOWED_KEYS = Object.freeze(['manifest', 'environment', 'evidenceLayers', 'disclosure']);
const PREP_FORBIDDEN_KEYS = Object.freeze([
  'outerMeta', 'windowValid', 'exclusiveWindow', 'windowValidChecks', 'windowValidFailedChecks',
  'chromeLockHeld', 'formalWindow', 'formalWindowValid', 'thresholds', 'windowPolicy', 'policy',
  'maxLoadPct', 'coldMount', 'hudL1', 'box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll',
  'visualEvidence', 'mountir', 'verdict', 'formalPass', 'overallPass',
]);
const FORBIDDEN_EXEMPTION_KEYS = Object.freeze([
  'capabilities', 'textMode', 'notApplicable', 'sceneKind', 'sceneType', 'pureVector',
  'vectorOnly', 'hasText', 'inkApplicable', 'inkMassApplicable',
]);
const ARM_WINDOW_CLAIM_KEYS = Object.freeze([
  'windowValid', 'exclusiveWindow', 'chromeLockHeld', 'formalWindow', 'formalWindowValid',
]);
const ARM_THRESHOLD_KEYS = Object.freeze(['thresholds', 'windowPolicy', 'policy', 'maxLoadPct']);
const GL_DRAW_TIER_KEYS = Object.freeze([
  'battleNoBackdrop', 'battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop',
]);
const SAMPLE_COUNT_BLOCKS = Object.freeze(['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
const OUTER_META_BOOL_FIELDS = Object.freeze([
  'drainTimedOut', 'lockCreatedByWrapper', 'lockReleased', 'lockExistsAfterRelease',
  'contextTrackingValid', 'functionalPass', 'probesPass', 'allLoadsOk',
]);
const OUTER_META_COUNT_FIELDS = Object.freeze([
  'slotsBeforeLock', 'preSlotsBeforeLock', 'preChromeCount', 'postChromeCount',
  'lockMissingDuringRunCount', 'foreignChromeMax', 'scriptExitCode', 'pageErrorsTotal',
  'contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax',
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

function isNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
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
  const clone = cloneStrict(value, '', errors, new Set(), 0);
  if (errors.length > 0) return { ok: false, value: null, errors };
  return { ok: true, value: clone, errors };
}

// ---------------------------------------------------------------------------
// Plan generation (dry-run, deterministic, never invokes a driver)
// ---------------------------------------------------------------------------

export function buildM1WindowPlan(options = {}) {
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
        pushError(errors, 'threshold-override-rejected', key, `options.${key} 被拒绝：M1 硬门阈值/窗口策略锁定，不接受任何覆盖（硬门零放宽）`);
      } else if (!ALLOWED_OPTION_KEYS.includes(key)) {
        pushError(errors, 'unexpected-option', key, `未知 options 字段 ${key}（只接受 ${ALLOWED_OPTION_KEYS.join(', ')}）`);
      }
    }
  }

  let windowId = M1_WINDOW_DEFAULT_WINDOW_ID;
  if (errors.length === 0 && hasOwn(opts, 'windowId')) {
    const raw = ownFieldSafe(opts, 'windowId');
    if (!raw.present || typeof raw.value !== 'string' || raw.value.trim().length === 0) {
      pushError(errors, 'invalid-option', 'windowId', `windowId 必须为非空字符串（收到 ${describe(raw.value)}）`);
    } else {
      windowId = raw.value;
    }
  }

  let phaseTimeoutMs = M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS;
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

  if (errors.length === 0 && hasOwn(opts, 'dryRun')) {
    const raw = ownFieldSafe(opts, 'dryRun');
    if (!raw.present || typeof raw.value !== 'boolean') {
      pushError(errors, 'invalid-option', 'dryRun', `dryRun 必须为布尔值（收到 ${describe(raw.value)}）`);
    } else {
      dryRun = raw.value;
    }
  }

  const provided = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) provided[name] = false;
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
        if (!M1_WINDOW_DRIVER_NAMES.includes(key)) {
          pushError(errors, 'unexpected-driver', `drivers.${key}`, `未知驱动 ${key}（只接受 ${M1_WINDOW_DRIVER_NAMES.join(', ')}）`);
        }
      }
      for (const name of M1_WINDOW_DRIVER_NAMES) {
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
  const missing = M1_WINDOW_DRIVER_NAMES.filter((name) => provided[name] !== true);

  const phases = M1_WINDOW_PHASES.map((phase) => deepFreeze({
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
    schemaVersion: M1_WINDOW_PLAN_SCHEMA_VERSION,
    kind: M1_WINDOW_PLAN_KIND,
    dryRun: true,
    mode: dryRun ? 'dry-run' : 'execute',
    windowId,
    generatedAt,
    phaseTimeoutMs,
    phases,
    inWindowPhaseIds: M1_WINDOW_IN_WINDOW_PHASE_IDS,
    drivers: {
      required: M1_WINDOW_DRIVER_NAMES,
      provided,
      missing,
      ready: planOk && missing.length === 0,
    },
    ready: planOk && missing.length === 0,
    lockedThresholds: LOCKED_THRESHOLDS_VIEW,
    goldenKind: 'official-golden',
    requiredOuterMetaFields: M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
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
  if (!isPlainObject(plan)) throw new TypeError('createM1WindowStateMachine: plan 必须为 buildM1WindowPlan() 生成的普通对象');
  if (plan.schemaVersion !== M1_WINDOW_PLAN_SCHEMA_VERSION || plan.kind !== M1_WINDOW_PLAN_KIND) {
    throw new TypeError(`createM1WindowStateMachine: plan schemaVersion/kind 必须为 ${M1_WINDOW_PLAN_SCHEMA_VERSION} / ${M1_WINDOW_PLAN_KIND}`);
  }
  const list = plan.phases;
  if (!Array.isArray(list) || list.length !== M1_WINDOW_PHASES.length) {
    throw new TypeError(`createM1WindowStateMachine: plan.phases 必须为 ${M1_WINDOW_PHASES.length} 个锁定阶段的数组（禁止伪造/跳过阶段）`);
  }
  for (let i = 0; i < M1_WINDOW_PHASES.length; i += 1) {
    const expected = M1_WINDOW_PHASES[i];
    const got = list[i];
    if (!isPlainObject(got)
      || got.id !== expected.id
      || got.order !== expected.order
      || got.inWindow !== expected.inWindow
      || got.driver !== expected.driver) {
      throw new TypeError(`createM1WindowStateMachine: plan.phases[${i}] 与锁定阶段表不一致（期望 ${expected.id}@${expected.order}，禁止伪造/重排阶段）`);
    }
    const deps = got.dependsOn;
    if (!Array.isArray(deps) || deps.length !== expected.dependsOn.length
      || deps.some((dep, j) => dep !== expected.dependsOn[j])) {
      throw new TypeError(`createM1WindowStateMachine: plan.phases[${i}].dependsOn 与锁定依赖不一致（禁止篡改阶段依赖）`);
    }
  }
}

export function createM1WindowStateMachine(plan) {
  validatePlanShape(plan);
  const rows = M1_WINDOW_PHASES.map((phase) => ({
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
      schemaVersion: M1_WINDOW_STATE_SCHEMA_VERSION,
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
      return { ok: false, code: 'unknown-phase', phaseId, message: `未知阶段 ${describe(phaseId)}（只接受 ${M1_WINDOW_PHASE_IDS.join(', ')}）` };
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
// outerMeta same-window verification (evaluateCleanWindow recheck + self-report
// conflicts + 27-field outerMeta shape)
// ---------------------------------------------------------------------------

function checkOuterMetaShape(meta, err) {
  // Required 27 fields (lockHeldThroughout accepts the lockHeldThroughoutOuterRun alias).
  for (const key of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    if (key === 'lockHeldThroughout') continue;
    if (!hasOwn(meta, key) || meta[key] === undefined) {
      err('outer-meta-field-missing', `outerMeta.${key}`, `缺少必需字段 outerMeta.${key}（正式 M1 outerMeta 27 字段形状）`);
    }
  }
  if (!hasOwn(meta, 'lockHeldThroughout') && !hasOwn(meta, 'lockHeldThroughoutOuterRun')) {
    err('outer-meta-field-missing', 'outerMeta.lockHeldThroughout', '缺少 outerMeta.lockHeldThroughout（或 lockHeldThroughoutOuterRun）');
  }

  for (const key of OUTER_META_BOOL_FIELDS) {
    if (!hasOwn(meta, key)) continue;
    if (typeof meta[key] !== 'boolean') {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为布尔值（收到 ${describe(meta[key])}）`);
    }
  }
  for (const key of OUTER_META_COUNT_FIELDS) {
    if (!hasOwn(meta, key)) continue;
    if (!isNonNegInt(meta[key])) {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为非负整数（收到 ${describe(meta[key])}）`);
    }
  }
  for (const key of ['postSlotsBeforeRelease', 'outerLockMissingCount']) {
    if (!hasOwn(meta, key)) continue;
    if (!isNonNegInt(meta[key])) {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为非负整数（收到 ${describe(meta[key])}）`);
    } else if (meta[key] !== 0) {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须等于 0（正式窗强制，收到 ${describe(meta[key])}）`);
    }
  }
  for (const key of ['foreignAccountingConsistent', 'preLockProbeRequired']) {
    if (!hasOwn(meta, key)) continue;
    if (typeof meta[key] !== 'boolean') {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为布尔值（收到 ${describe(meta[key])}）`);
    } else if (meta[key] !== true) {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为布尔 true（正式窗强制，收到 ${describe(meta[key])}）`);
    }
  }
  if (hasOwn(meta, 'maxLoadPctObserved') && !isNonNegNumber(meta.maxLoadPctObserved)) {
    err('outer-meta-field-invalid', 'outerMeta.maxLoadPctObserved', `outerMeta.maxLoadPctObserved 必须为非负有限数值（收到 ${describe(meta.maxLoadPctObserved)}）`);
  }
  for (const key of ['lockHeldThroughout', 'lockHeldThroughoutOuterRun']) {
    if (hasOwn(meta, key) && typeof meta[key] !== 'boolean') {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为布尔值（收到 ${describe(meta[key])}）`);
    }
  }

  // post-drift: postDriftRatio single field OR inLockPostDriftRatio + outerPostDriftRatio pair.
  let postDriftValid = false;
  if (hasOwn(meta, 'postDriftRatio')) {
    if (isPositiveFinite(meta.postDriftRatio)) {
      postDriftValid = true;
    } else {
      err('outer-meta-field-invalid', 'outerMeta.postDriftRatio', `outerMeta.postDriftRatio 必须为正有限数值（收到 ${describe(meta.postDriftRatio)}）`);
    }
  }
  const checkDrift = (key) => {
    if (!hasOwn(meta, key)) return false;
    if (!isPositiveFinite(meta[key])) {
      err('outer-meta-field-invalid', `outerMeta.${key}`, `outerMeta.${key} 必须为正有限数值（收到 ${describe(meta[key])}）`);
      return false;
    }
    return true;
  };
  const inLockValid = checkDrift('inLockPostDriftRatio');
  const outerValid = checkDrift('outerPostDriftRatio');
  if (!postDriftValid) {
    if (!hasOwn(meta, 'inLockPostDriftRatio') && !inLockValid) {
      err('outer-meta-field-missing', 'outerMeta.inLockPostDriftRatio', '缺少 outerMeta.inLockPostDriftRatio（或 postDriftRatio）');
    }
    if (!hasOwn(meta, 'outerPostDriftRatio') && !outerValid) {
      err('outer-meta-field-missing', 'outerMeta.outerPostDriftRatio', '缺少 outerMeta.outerPostDriftRatio（或 postDriftRatio）');
    }
  }

  if (hasOwn(meta, 'sampleCounts')) {
    if (!isPlainObject(meta.sampleCounts)) {
      err('outer-meta-field-invalid', 'outerMeta.sampleCounts', 'outerMeta.sampleCounts 必须为对象');
    } else {
      for (const block of SAMPLE_COUNT_BLOCKS) {
        const p = `outerMeta.sampleCounts.${block}`;
        if (!hasOwn(meta.sampleCounts, block)) {
          err('outer-meta-field-missing', p, `缺少必需字段 ${p}`);
        } else if (!isNonNegInt(meta.sampleCounts[block])) {
          err('outer-meta-field-invalid', p, `${p} 必须为非负整数（收到 ${describe(meta.sampleCounts[block])}）`);
        }
      }
    }
  }

  if (hasOwn(meta, 'probes')) {
    if (!isPlainObject(meta.probes)) {
      err('outer-meta-field-invalid', 'outerMeta.probes', 'outerMeta.probes 必须为对象');
    } else {
      const probeSpecs = [
        ['preWindow', true, false],
        ['postWindow', true, false],
        ['preLock', false, true],
      ];
      for (const [key, requirePass, requireMaxDeviationPct] of probeSpecs) {
        const pPath = `outerMeta.probes.${key}`;
        if (!hasOwn(meta.probes, key)) {
          err('outer-meta-field-missing', pPath, `缺少必需字段 ${pPath}`);
          continue;
        }
        const probe = meta.probes[key];
        if (!isPlainObject(probe)) {
          err('outer-meta-field-invalid', pPath, `${pPath} 必须为对象`);
          continue;
        }
        if (requirePass) {
          if (!hasOwn(probe, 'pass')) {
            err('outer-meta-field-missing', `${pPath}.pass`, `缺少必需字段 ${pPath}.pass`);
          } else if (typeof probe.pass !== 'boolean') {
            err('outer-meta-field-invalid', `${pPath}.pass`, `${pPath}.pass 必须为布尔值（收到 ${describe(probe.pass)}）`);
          }
        } else if (hasOwn(probe, 'pass') && typeof probe.pass !== 'boolean') {
          err('outer-meta-field-invalid', `${pPath}.pass`, `${pPath}.pass 必须为布尔值（收到 ${describe(probe.pass)}）`);
        }
        if (requireMaxDeviationPct) {
          if (!hasOwn(probe, 'maxDeviationPct')) {
            err('outer-meta-field-missing', `${pPath}.maxDeviationPct`, `缺少必需字段 ${pPath}.maxDeviationPct`);
          } else if (typeof probe.maxDeviationPct !== 'number' || !Number.isFinite(probe.maxDeviationPct)) {
            err('outer-meta-field-invalid', `${pPath}.maxDeviationPct`, `${pPath}.maxDeviationPct 必须为有限数值（收到 ${describe(probe.maxDeviationPct)}）`);
          }
        }
        if (!hasOwn(probe, 'ratioValues')) {
          err('outer-meta-field-missing', `${pPath}.ratioValues`, `缺少必需字段 ${pPath}.ratioValues`);
        } else if (!Array.isArray(probe.ratioValues) || probe.ratioValues.length === 0) {
          err('outer-meta-field-invalid', `${pPath}.ratioValues`, `${pPath}.ratioValues 必须为非空数值数组`);
        } else if (probe.ratioValues.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
          err('outer-meta-field-invalid', `${pPath}.ratioValues`, `${pPath}.ratioValues 元素必须为有限数值`);
        }
      }
    }
  }
}

/**
 * Verify a raw clean-window outerMeta for the single formal M1 window.
 * Pure, fail-closed, never throws; returns a deep-frozen summary.
 * @param {object} outerMeta
 */
export function verifyM1WindowOuterMeta(outerMeta) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const addOnce = (code, path, message, extra) => {
    const key = `${code}|${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ source: 'window-orchestrator', code, path: path === undefined || path === '' ? '$' : path, message, ...(extra || {}) });
  };
  const failSummary = (failedChecks, checks, windowValid, exclusiveWindow, structureOk) => deepFreeze({
    ok: false,
    windowValid,
    exclusiveWindow,
    failedChecks,
    checks,
    structureOk,
    errors,
    warnings,
  });

  const snap = strictSnapshot(outerMeta);
  if (!snap.ok) {
    for (const e of snap.errors.slice(0, 24)) addOnce(e.code, e.path, e.message);
    return failSummary([], {}, false, false, false);
  }
  const meta = snap.value;
  if (!isPlainObject(meta)) {
    addOnce('outer-meta-invalid-type', 'outerMeta', `outerMeta 必须为普通对象（干净窗原始元数据，收到 ${describe(meta)}）`);
    return failSummary([], {}, false, false, false);
  }

  let evaluation;
  try {
    evaluation = evaluateCleanWindow({ outerMeta: meta });
  } catch (error) {
    addOnce('outer-meta-verification-error', 'outerMeta', `evaluateCleanWindow 抛错：${safeErrorMessage(error)}`);
    return failSummary([], {}, false, false, false);
  }
  if (evaluation === null || typeof evaluation !== 'object') {
    addOnce('outer-meta-verification-error', 'outerMeta', 'evaluateCleanWindow 返回非预期结果');
    return failSummary([], {}, false, false, false);
  }
  const failedChecks = Array.isArray(evaluation.failedChecks)
    ? evaluation.failedChecks.filter((item) => typeof item === 'string').slice()
    : [];
  const checks = isPlainObject(evaluation.checks) ? { ...evaluation.checks } : {};
  const recomputedWindowValid = evaluation.windowValid === true;
  const recomputedExclusive = evaluation.exclusiveWindow === true;

  const shapeErrors = [];
  checkOuterMetaShape(meta, (code, path, message) => shapeErrors.push({ code, path, message }));
  for (const e of shapeErrors) addOnce(e.code, e.path, e.message);

  if (hasOwn(meta, 'windowValid')) {
    if (typeof meta.windowValid !== 'boolean') {
      addOnce('outer-meta-self-report-invalid', 'outerMeta.windowValid', `outerMeta.windowValid 必须为布尔值（收到 ${describe(meta.windowValid)}）`);
    } else if (meta.windowValid !== true) {
      addOnce('outer-meta-window-declaration-conflict', 'outerMeta.windowValid', `outerMeta.windowValid=${meta.windowValid}，正式单窗要求干净窗自报为 true`);
    } else if (!recomputedWindowValid) {
      addOnce(
        'outer-meta-self-report-conflict',
        'outerMeta.windowValid',
        `outerMeta 自报 windowValid=true，但 evaluateCleanWindow 现场复核未通过（failedChecks=${failedChecks.join(', ') || 'unknown'}）`,
        { failedChecks: failedChecks.slice() },
      );
    }
  }
  if (hasOwn(meta, 'exclusiveWindow')) {
    if (typeof meta.exclusiveWindow !== 'boolean') {
      addOnce('outer-meta-self-report-invalid', 'outerMeta.exclusiveWindow', `outerMeta.exclusiveWindow 必须为布尔值（收到 ${describe(meta.exclusiveWindow)}）`);
    } else if (meta.exclusiveWindow !== true) {
      addOnce('outer-meta-exclusive-window-declaration-conflict', 'outerMeta.exclusiveWindow', `outerMeta.exclusiveWindow=${meta.exclusiveWindow}，正式单窗要求独占窗自报为 true`);
    } else if (!recomputedExclusive) {
      addOnce('outer-meta-self-report-conflict', 'outerMeta.exclusiveWindow', 'outerMeta 自报 exclusiveWindow=true，但 evaluateCleanWindow 现场复核独占锁证据未满足');
    }
  }
  if (hasOwn(meta, 'windowValidFailedChecks')) {
    if (!Array.isArray(meta.windowValidFailedChecks)) {
      addOnce('outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks', 'outerMeta.windowValidFailedChecks 必须为数组');
    } else if (meta.windowValidFailedChecks.length > 0) {
      addOnce('outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks', `outerMeta.windowValidFailedChecks 非空（${meta.windowValidFailedChecks.length} 项），与干净窗通过结论矛盾`);
    } else if (failedChecks.length > 0) {
      addOnce('outer-meta-self-report-conflict', 'outerMeta.windowValidFailedChecks', `outerMeta 自报空失败列表，但 evaluateCleanWindow 检出失败：${failedChecks.join(', ')}`);
    }
  }
  if (hasOwn(meta, 'windowValidChecks')) {
    if (!isPlainObject(meta.windowValidChecks)) {
      addOnce('outer-meta-failed-checks-conflict', 'outerMeta.windowValidChecks', 'outerMeta.windowValidChecks 必须为检查结果对象');
    } else {
      for (const key of Object.keys(meta.windowValidChecks)) {
        const value = meta.windowValidChecks[key];
        if (value === false) {
          addOnce('outer-meta-failed-checks-conflict', `outerMeta.windowValidChecks.${key}`, `outerMeta.windowValidChecks.${key}=false，与干净窗复核通过结论矛盾`);
        } else if (value === true && failedChecks.includes(key)) {
          addOnce('outer-meta-self-report-conflict', `outerMeta.windowValidChecks.${key}`, `outerMeta.windowValidChecks.${key}=true，但 evaluateCleanWindow 复核该检查失败`);
        }
      }
    }
  }
  if (hasOwn(meta, 'probesPass') && meta.probesPass === true && checks.probesPass === false) {
    addOnce('outer-meta-self-report-conflict', 'outerMeta.probesPass', 'outerMeta 自报 probesPass=true，但 evaluateCleanWindow 复核探针检查失败');
  }
  if (hasOwn(meta, 'allLoadsOk') && meta.allLoadsOk === true && checks.allLoadsOk === false) {
    addOnce('outer-meta-self-report-conflict', 'outerMeta.allLoadsOk', 'outerMeta 自报 allLoadsOk=true，但 evaluateCleanWindow 复核负载条件失败');
  }
  if (hasOwn(meta, 'fatalError')) {
    const fatal = meta.fatalError;
    if (fatal !== null && fatal !== undefined && fatal !== false && fatal !== '') {
      addOnce('outer-meta-fatal-error', 'outerMeta.fatalError', `outerMeta 记录了 fatalError=${describe(fatal)}，拒绝采信本次窗口`);
    }
  }

  if (!recomputedWindowValid) {
    addOnce(
      'outer-meta-window-invalid',
      'outerMeta',
      `evaluateCleanWindow 现场复核 windowValid=false（failedChecks=${failedChecks.join(', ') || 'unknown'}）`,
      { failedChecks: failedChecks.slice() },
    );
  }
  if (!recomputedExclusive) {
    addOnce('outer-meta-exclusive-window-invalid', 'outerMeta', 'evaluateCleanWindow 现场复核独占锁证据未满足（exclusiveWindow=false）');
  }

  const structureOk = shapeErrors.length === 0;
  const ok = errors.length === 0
    && structureOk
    && recomputedWindowValid
    && recomputedExclusive;
  return deepFreeze({
    ok,
    windowValid: recomputedWindowValid,
    exclusiveWindow: recomputedExclusive,
    failedChecks,
    checks,
    structureOk,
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

function checkArmForbiddenKeys(raw, armPath, errors) {
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      errors.push({ code: 'forbidden-exemption-field', path: `${armPath}.${key}`, message: `${armPath}.${key} 禁止携带正式 M1 豁免声明字段` });
    } else if (ARM_WINDOW_CLAIM_KEYS.includes(key)) {
      errors.push({ code: 'window-claim-forbidden', path: `${armPath}.${key}`, message: `${armPath}.${key} 禁止由测量臂自报窗口结论（窗口只用外层 outerMeta 现场复核）` });
    } else if (ARM_THRESHOLD_KEYS.includes(key)) {
      errors.push({ code: 'threshold-override-rejected', path: `${armPath}.${key}`, message: `${armPath}.${key} 被拒绝：M1 硬门阈值锁定，不接受臂侧覆盖` });
    }
  }
}

function checkNonNegNumber(obj, key, path, { integer = false, positive = false } = {}, errors) {
  const field = ownFieldSafe(obj, key);
  if (!field.present) {
    errors.push({ code: 'missing-field', path, message: `缺少必需字段 ${path}` });
    return null;
  }
  const value = field.value;
  if (typeof value !== 'number') {
    errors.push({ code: 'invalid-type', path, message: `${path} 必须为数值（收到 ${describe(value)}）` });
    return null;
  }
  if (!Number.isFinite(value)) {
    errors.push({ code: 'invalid-number', path, message: `${path} 必须为有限数值（收到 ${describe(value)}）` });
    return null;
  }
  if (positive ? !(value > 0) : !(value >= 0)) {
    errors.push({ code: 'invalid-value', path, message: `${path} 必须${positive ? ' > 0' : ' >= 0'}（收到 ${value}）` });
    return null;
  }
  if (integer && !Number.isInteger(value)) {
    errors.push({ code: 'invalid-value', path, message: `${path} 必须为整数（收到 ${value}）` });
    return null;
  }
  return value;
}

function validateSamplesArray(value, path, errors) {
  if (!Array.isArray(value)) {
    errors.push({ code: 'invalid-type', path, message: `${path} 必须为非负有限数值数组（收到 ${describe(value)}）` });
    return;
  }
  if (value.length === 0) {
    errors.push({ code: 'invalid-value', path, message: `${path} 不能为空数组` });
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
      errors.push({ code: 'invalid-number', path: `${path}[${i}]`, message: `${path}[${i}] 必须为非负有限数值（收到 ${describe(item)}）` });
      return;
    }
  }
}

function requirePlainObjectField(raw, key, path, errors, message) {
  const field = ownFieldSafe(raw, key);
  if (!field.present) {
    errors.push({ code: 'missing-field', path, message: message ? `${message}（缺少 ${path}）` : `缺少必需字段 ${path}` });
    return null;
  }
  if (!isPlainObject(field.value)) {
    errors.push({ code: 'invalid-type', path, message: `${path} 必须为普通对象（收到 ${describe(field.value)}）` });
    return null;
  }
  return field.value;
}

function requirePerDpr(raw, armPath, errors) {
  const perDpr = requirePlainObjectField(raw, 'perDpr', `${armPath}.perDpr`, errors, `${armPath} 必须携带按 DPR 分键的实测对象（键 "1"/"2"）`);
  if (!perDpr) return null;
  const entries = {};
  let ok = true;
  for (const dpr of ['1', '2']) {
    const entry = ownFieldSafe(perDpr, dpr);
    if (!entry.present) {
      errors.push({ code: 'missing-dpr', path: `${armPath}.perDpr.${dpr}`, message: `${armPath} 缺少 DPR=${dpr} 实测（双测硬要求，拒绝单 DPR 冒充）` });
      ok = false;
      continue;
    }
    if (!isPlainObject(entry.value)) {
      errors.push({ code: 'invalid-type', path: `${armPath}.perDpr.${dpr}`, message: `${armPath}.perDpr.${dpr} 必须为普通对象（收到 ${describe(entry.value)}）` });
      ok = false;
      continue;
    }
    entries[dpr] = entry.value;
  }
  return ok ? entries : null;
}

function validatePrepOutput(raw) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  if (!isPlainObject(raw)) {
    err('pre-lock-prep-invalid-output', '$', 'prepareWindow 必须返回普通对象 { manifest, environment, evidenceLayers, disclosure }');
    return validationFailure(errors);
  }
  for (const key of Object.keys(raw)) {
    if (PREP_FORBIDDEN_KEYS.includes(key)) {
      err('pre-lock-prep-forbidden-field', key, `prepareWindow 禁止提供 ${key}（窗口证据/阈值/臂数据/裁决由对应阶段与锁定模块负责）`);
    } else if (!PREP_ALLOWED_KEYS.includes(key)) {
      err('pre-lock-prep-unexpected-field', key, `prepareWindow 未知输出字段 ${key}（只接受 ${PREP_ALLOWED_KEYS.join(', ')}）`);
    }
  }
  for (const key of PREP_ALLOWED_KEYS) {
    if (!hasOwn(raw, key)) {
      err('pre-lock-prep-missing-field', key, `prepareWindow 缺少必需字段 ${key}`);
    } else if (!isPlainObject(raw[key])) {
      err('pre-lock-prep-invalid-output', key, `prepareWindow.${key} 必须为普通对象`);
    }
  }
  if (errors.length === 0) {
    let check = null;
    try {
      check = validateM1FormalEnvManifest(raw.manifest);
    } catch (error) {
      err('pre-lock-prep-invalid-manifest', 'manifest', `manifest 正式环境校验抛错：${safeErrorMessage(error)}`);
    }
    if (check !== null) {
      if (check.ok !== true) {
        for (const e of check.errors) {
          err('pre-lock-prep-invalid-manifest', `manifest.${e.path === '$' ? '' : e.path}`, e.message);
        }
      }
      const viewportField = ownFieldSafe(raw.manifest, 'viewport');
      if (!viewportField.present || !isPlainObject(viewportField.value)) {
        err('pre-lock-prep-invalid-manifest', 'manifest.viewport', 'manifest 必须锁定 viewport（width/height 正有限数值）');
      } else {
        checkNonNegNumber(viewportField.value, 'width', 'manifest.viewport.width', { positive: true }, errors);
        checkNonNegNumber(viewportField.value, 'height', 'manifest.viewport.height', { positive: true }, errors);
      }
      const dprsField = ownFieldSafe(raw.manifest, 'dprs');
      if (!dprsField.present || !Array.isArray(dprsField.value) || !dprsField.value.includes(1) || !dprsField.value.includes(2)) {
        err('pre-lock-prep-invalid-manifest', 'manifest.dprs', 'manifest.dprs 必须同时包含 DPR=1 与 DPR=2（双测硬要求）');
      }
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return {
    ok: true,
    value: {
      manifest: raw.manifest,
      environment: raw.environment,
      evidenceLayers: raw.evidenceLayers,
      disclosure: raw.disclosure,
    },
  };
}

function validateColdMountOutput(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'cold-mount-invalid-output', path: '$', message: 'runColdMountArm 必须返回 coldMount 测量段对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'coldMount', errors);
  const frameField = ownFieldSafe(raw, 'frameMs');
  if (!frameField.present) {
    errors.push({ code: 'missing-field', path: 'coldMount.frameMs', message: '缺少必需字段 coldMount.frameMs' });
  } else if (typeof frameField.value === 'number') {
    checkNonNegNumber(raw, 'frameMs', 'coldMount.frameMs', {}, errors);
  } else if (isPlainObject(frameField.value)) {
    checkNonNegNumber(frameField.value, 'max', 'coldMount.frameMs.max', {}, errors);
    const samplesField = ownFieldSafe(frameField.value, 'samples');
    if (samplesField.present) validateSamplesArray(samplesField.value, 'coldMount.frameMs.samples', errors);
  } else {
    errors.push({ code: 'invalid-type', path: 'coldMount.frameMs', message: `coldMount.frameMs 必须为峰值数值或含 max 的统计对象（收到 ${describe(frameField.value)}）` });
  }
  checkNonNegNumber(raw, 'rowT', 'coldMount.rowT', {}, errors);
  checkNonNegNumber(raw, 'wallToSettled', 'coldMount.wallToSettled', {}, errors);
  checkNonNegNumber(raw, 'syncMs', 'coldMount.syncMs', {}, errors);
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
}

function validateHudL1Output(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'hud-l1-invalid-output', path: '$', message: 'runHudL1Arm 必须返回 hudL1 测量段对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'hudL1', errors);
  checkNonNegNumber(raw, 'kernelStep', 'hudL1.kernelStep', { integer: true }, errors);
  checkNonNegNumber(raw, 'measureText', 'hudL1.measureText', { integer: true }, errors);
  const slotField = ownFieldSafe(raw, 'slotJsMs');
  if (!slotField.present) {
    errors.push({ code: 'missing-field', path: 'hudL1.slotJsMs', message: '缺少必需字段 hudL1.slotJsMs' });
  } else if (!isPlainObject(slotField.value)) {
    errors.push({ code: 'invalid-type', path: 'hudL1.slotJsMs', message: `hudL1.slotJsMs 必须为统计对象（median/max/samples，收到 ${describe(slotField.value)}）` });
  } else {
    const slot = slotField.value;
    checkNonNegNumber(slot, 'median', 'hudL1.slotJsMs.median', {}, errors);
    checkNonNegNumber(slot, 'max', 'hudL1.slotJsMs.max', {}, errors);
    const samplesField = ownFieldSafe(slot, 'samples');
    if (!samplesField.present) {
      errors.push({ code: 'missing-field', path: 'hudL1.slotJsMs.samples', message: '缺少必需字段 hudL1.slotJsMs.samples' });
    } else {
      validateSamplesArray(samplesField.value, 'hudL1.slotJsMs.samples', errors);
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
}

function validateBoxArmOutput(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'box-invalid-output', path: '$', message: 'runBoxArm 必须返回 raw box 证据臂对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'box', errors);
  const sourceField = ownFieldSafe(raw, 'source');
  if (!sourceField.present || sourceField.value !== 'chrome-dom-boxes') {
    errors.push({ code: 'box-source-invalid', path: 'box.source', message: `box 必须来自真实 Chrome DOM 盒测量（source=${JSON.stringify('chrome-dom-boxes')}，收到 ${describe(sourceField.present ? sourceField.value : undefined)}）` });
  }
  requirePlainObjectField(raw, 'environment', 'box.environment', errors, 'box 缺少 environment 声明，必须与正式 manifest 同环境');
  const perDpr = requirePerDpr(raw, 'box', errors);
  if (perDpr) {
    for (const dpr of ['1', '2']) {
      const entry = perDpr[dpr];
      const base = `box.perDpr.${dpr}`;
      checkNonNegNumber(entry, 'maxBoxDelta', `${base}.maxBoxDelta`, {}, errors);
      checkNonNegNumber(entry, 'rectDiffCount', `${base}.rectDiffCount`, { integer: true }, errors);
      checkNonNegNumber(entry, 'onlyReference', `${base}.onlyReference`, { integer: true }, errors);
      checkNonNegNumber(entry, 'onlyAdapted', `${base}.onlyAdapted`, { integer: true }, errors);
      const textMismatches = ownFieldSafe(entry, 'textMismatches');
      if (textMismatches.present) {
        if (!isNonNegInt(textMismatches.value)) {
          errors.push({ code: 'invalid-metric', path: `${base}.textMismatches`, message: `${base}.textMismatches 必须为非负整数（收到 ${describe(textMismatches.value)}）` });
        } else if (textMismatches.value > 0) {
          errors.push({ code: 'text-mismatch', path: `${base}.textMismatches`, message: `${base}.textMismatches=${textMismatches.value} > 0（断行文本不一致，拒绝产出测量段）` });
        }
      }
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
}

function validateVsChromeArmOutput(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'vs-chrome-invalid-output', path: '$', message: 'runVsChromeArm 必须返回 raw vsChrome 证据臂对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'vsChrome', errors);
  const provField = ownFieldSafe(raw, 'goldenProvenance');
  if (!provField.present || provField.value !== 'official-chrome') {
    errors.push({ code: 'golden-provenance-invalid', path: 'vsChrome.goldenProvenance', message: `golden 只能溯源原版 Chrome：goldenProvenance 必须等于 ${JSON.stringify('official-chrome')}（收到 ${describe(provField.present ? provField.value : undefined)}）` });
  }
  const kindField = ownFieldSafe(raw, 'goldenKind');
  if (!kindField.present) {
    errors.push({ code: 'golden-kind-missing', path: 'vsChrome.goldenKind', message: `缺少显式 goldenKind（正式装配要求 goldenKind === ${JSON.stringify('official-golden')}，dom-mirror 等合成参考证据拒绝）` });
  } else if (kindField.value !== 'official-golden') {
    errors.push({ code: 'golden-kind-invalid', path: 'vsChrome.goldenKind', message: `goldenKind 必须等于 ${JSON.stringify('official-golden')}（拒绝 dom-mirror 等合成参考证据，收到 ${describe(kindField.value)}）` });
  }
  requirePlainObjectField(raw, 'goldenEnvironment', 'vsChrome.goldenEnvironment', errors, 'vsChrome 缺少 goldenEnvironment 声明，必须与正式 manifest 同环境');
  for (const key of ['goldenSource', 'goldenCorpusHash']) {
    const field = ownFieldSafe(raw, key);
    if (field.present && !isNonEmptyString(field.value)) {
      errors.push({ code: 'invalid-type', path: `vsChrome.${key}`, message: `vsChrome.${key} 若提供必须为非空字符串（收到 ${describe(field.value)}）` });
    }
  }
  const perDpr = requirePerDpr(raw, 'vsChrome', errors);
  if (perDpr) {
    for (const dpr of ['1', '2']) {
      const entry = perDpr[dpr];
      const base = `vsChrome.perDpr.${dpr}`;
      checkNonNegNumber(entry, 'paint', `${base}.paint`, {}, errors);
      checkNonNegNumber(entry, 'blob', `${base}.blob`, { integer: true }, errors);
      checkNonNegNumber(entry, 'ink', `${base}.ink`, {}, errors);
      checkNonNegNumber(entry, 'inkMass', `${base}.inkMass`, {}, errors);
      for (const [key, code] of [['textRectsCount', 'ink-unmeasured'], ['evaluatedInkMassBands', 'ink-unmeasured']]) {
        const field = ownFieldSafe(entry, key);
        if (!field.present) {
          errors.push({ code, path: `${base}.${key}`, message: `${base}.${key} 缺少实测，无法证明 ink/inkMass 已实测（拒绝空表恒 0 冒充）` });
        } else if (!isNonNegInt(field.value)) {
          errors.push({ code: 'invalid-metric', path: `${base}.${key}`, message: `${base}.${key} 必须为非负整数（收到 ${describe(field.value)}）` });
        } else if (field.value === 0) {
          errors.push({ code, path: `${base}.${key}`, message: `${base}.${key}=0，ink/inkMass 无实测面（正式 M1 禁止豁免）` });
        }
      }
      const textMismatches = ownFieldSafe(entry, 'textMismatches');
      if (textMismatches.present) {
        if (!isNonNegInt(textMismatches.value)) {
          errors.push({ code: 'invalid-metric', path: `${base}.textMismatches`, message: `${base}.textMismatches 必须为非负整数（收到 ${describe(textMismatches.value)}）` });
        } else if (textMismatches.value > 0) {
          errors.push({ code: 'text-mismatch', path: `${base}.textMismatches`, message: `${base}.textMismatches=${textMismatches.value} > 0（文字内容不一致，拒绝产出测量段）` });
        }
      }
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
}

function validateIrVsOldArmOutput(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'ir-vs-old-invalid-output', path: '$', message: 'runIrVsOldArm 必须返回 raw irVsOld 证据臂对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'irVsOld', errors);
  const armField = ownFieldSafe(raw, 'arm');
  if (!armField.present || armField.value !== 'old-pipeline') {
    errors.push({ code: 'irvsold-arm-invalid', path: 'irVsOld.arm', message: `irVsOld 必须来自旧管线同引擎对拍臂（arm=${JSON.stringify('old-pipeline')}，收到 ${describe(armField.present ? armField.value : undefined)}）` });
  }
  const settledField = ownFieldSafe(raw, 'settled');
  if (!settledField.present || settledField.value !== true) {
    errors.push({ code: 'irvsold-not-settled', path: 'irVsOld.settled', message: 'irVsOld 必须为停稳帧测量（settled=true），未停稳帧不得充当内部两臂回归门证据' });
  }
  requirePlainObjectField(raw, 'environment', 'irVsOld.environment', errors, 'irVsOld 缺少 environment 声明，必须与正式 manifest 同环境');
  const perDpr = requirePerDpr(raw, 'irVsOld', errors);
  if (perDpr) {
    for (const dpr of ['1', '2']) {
      const entry = perDpr[dpr];
      const base = `irVsOld.perDpr.${dpr}`;
      checkNonNegNumber(entry, 'deltaGt4', `${base}.deltaGt4`, { integer: true }, errors);
      checkNonNegNumber(entry, 'maxDelta', `${base}.maxDelta`, {}, errors);
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
}

function validateGlDrawOutput(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'gl-draw-invalid-output', path: '$', message: 'runGlDrawArm 必须返回 glDraw 测量段对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'glDraw', errors);
  for (const key of GL_DRAW_TIER_KEYS) {
    const field = ownFieldSafe(raw, key);
    const path = `glDraw.${key}`;
    if (!field.present) {
      errors.push({ code: 'missing-field', path, message: `缺少必需字段 ${path}` });
    } else if (field.value === null) {
      errors.push({ code: 'invalid-type', path, message: `${path} 为 null（not-measured 不完整臂）；正式 bundle 必须给出四档实测值，拒绝以默认值/0 填充` });
    } else if (typeof field.value !== 'number') {
      errors.push({ code: 'invalid-type', path, message: `${path} 必须为数值（收到 ${describe(field.value)}）` });
    } else if (!Number.isFinite(field.value)) {
      errors.push({ code: 'invalid-number', path, message: `${path} 必须为有限数值（收到 ${describe(field.value)}）` });
    } else if (field.value < 0) {
      errors.push({ code: 'invalid-value', path, message: `${path} 必须 >= 0（收到 ${field.value}）` });
    }
  }
  const countingField = ownFieldSafe(raw, 'counting');
  if (countingField.present) {
    if (!isPlainObject(countingField.value)) {
      errors.push({ code: 'invalid-type', path: 'glDraw.counting', message: 'glDraw.counting 若提供必须为对象' });
    } else {
      const threeField = ownFieldSafe(countingField.value, 'threeExcluded');
      if (threeField.present) {
        if (typeof threeField.value !== 'boolean') {
          errors.push({ code: 'invalid-type', path: 'glDraw.counting.threeExcluded', message: 'glDraw.counting.threeExcluded 必须为布尔值' });
        } else if (threeField.value !== true) {
          errors.push({ code: 'gl-three-not-excluded', path: 'glDraw.counting.threeExcluded', message: 'GL 计数必须显式剔除 Three（glDraw.counting.threeExcluded=true）' });
        }
      }
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
}

function validateScrollOutput(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    errors.push({ code: 'scroll-invalid-output', path: '$', message: 'runScrollArm 必须返回 scroll 测量段对象' });
    return validationFailure(errors);
  }
  checkArmForbiddenKeys(raw, 'scroll', errors);
  for (const key of ['liveBackdrop', 'prebakedBackdrop']) {
    const path = `scroll.${key}`;
    const field = ownFieldSafe(raw, key);
    if (!field.present) {
      errors.push({ code: 'missing-field', path, message: `缺少必需字段 ${path}` });
      continue;
    }
    if (!isPlainObject(field.value)) {
      errors.push({ code: 'invalid-type', path, message: `${path} 必须为对象（收到 ${describe(field.value)}）` });
      continue;
    }
    const meanField = ownFieldSafe(field.value, 'drawMsMean');
    const meanPath = `${path}.drawMsMean`;
    if (!meanField.present) {
      errors.push({ code: 'missing-field', path: meanPath, message: `缺少必需字段 ${meanPath}` });
    } else if (meanField.value === null) {
      errors.push({ code: 'invalid-type', path: meanPath, message: `${meanPath} 为 null（not-measured 不完整臂）；正式 bundle 必须给出实测值` });
    } else if (typeof meanField.value !== 'number') {
      errors.push({ code: 'invalid-type', path: meanPath, message: `${meanPath} 必须为数值（收到 ${describe(meanField.value)}）` });
    } else if (!Number.isFinite(meanField.value)) {
      errors.push({ code: 'invalid-number', path: meanPath, message: `${meanPath} 必须为有限数值（收到 ${describe(meanField.value)}）` });
    } else if (meanField.value < 0) {
      errors.push({ code: 'invalid-value', path: meanPath, message: `${meanPath} 必须 >= 0（收到 ${meanField.value}）` });
    }
  }
  for (const key of ['gpuMs', 'frameIntervalP95']) {
    const path = `scroll.${key}`;
    const field = ownFieldSafe(raw, key);
    if (!field.present) {
      errors.push({ code: 'missing-field', path, message: `缺少必需字段 ${path}` });
    } else if (field.value === null) {
      errors.push({ code: 'invalid-type', path, message: `${path} 为 null（not-measured）；正式 bundle 必须给出实测值` });
    } else if (typeof field.value !== 'number') {
      errors.push({ code: 'invalid-type', path, message: `${path} 必须为数值（收到 ${describe(field.value)}）` });
    } else if (!Number.isFinite(field.value)) {
      errors.push({ code: 'invalid-number', path, message: `${path} 必须为有限数值（收到 ${describe(field.value)}）` });
    } else if (field.value < 0) {
      errors.push({ code: 'invalid-value', path, message: `${path} 必须 >= 0（收到 ${field.value}）` });
    }
  }
  if (errors.length > 0) return validationFailure(errors);
  return { ok: true, value: raw };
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
    verdictSchemaVersion: verdict.verdictSchemaVersion,
    reportSchemaVersion: verdict.reportSchemaVersion,
    formalPass: verdict.formalPass === true,
    accepted: verdict.accepted === true,
    schema: isPlainObject(verdict.schema)
      ? { ok: verdict.schema.ok === true, errorCount: verdict.schema.errorCount }
      : null,
    window: isPlainObject(verdict.window)
      ? {
        windowValid: verdict.window.windowValid,
        exclusiveWindow: verdict.window.exclusiveWindow,
        source: verdict.window.source,
        conflict: verdict.window.conflict,
        outerMetaPresent: verdict.window.outerMetaPresent,
        failedChecks: verdict.window.failedChecks,
        verifiedWindowValid: verdict.window.verifiedWindowValid,
        selfDeclaredWindowValid: verdict.window.selfDeclaredWindowValid,
      }
      : null,
    summary: isPlainObject(verdict.summary)
      ? {
        overallPass: verdict.summary.overallPass,
        gateSubsetPass: verdict.summary.gateSubsetPass,
        partial: verdict.summary.partial,
        totalCount: verdict.summary.totalCount,
        passedCount: verdict.summary.passedCount,
        failedCount: verdict.summary.failedCount,
        missingCount: verdict.summary.missingCount,
        notApplicableCount: verdict.summary.notApplicableCount,
        notMeasuredCount: verdict.summary.notMeasuredCount,
        windowValid: verdict.summary.windowValid,
        exclusiveWindow: verdict.summary.exclusiveWindow,
        windowEvidenceSource: verdict.summary.windowEvidenceSource,
        goldenProvenance: verdict.summary.goldenProvenance,
        goldenKind: verdict.summary.goldenKind,
      }
      : null,
    gates: Array.isArray(verdict.gates)
      ? verdict.gates.map((g) => (isPlainObject(g)
        ? { gateId: g.gateId, status: g.status, measured: g.measured, threshold: g.threshold, message: g.message }
        : null))
      : null,
    rejectedReasons: Array.isArray(verdict.rejectedReasons)
      ? verdict.rejectedReasons.map((r) => (isPlainObject(r) ? r.code : null))
      : null,
    disclosure: isPlainObject(verdict.disclosure)
      ? {
        tierCounts: verdict.disclosure.tierCounts,
        dprReadback: verdict.disclosure.dprReadback,
        golden: verdict.disclosure.golden,
        glCounting: verdict.disclosure.glCounting,
        bootPrewarm: verdict.disclosure.bootPrewarm === undefined ? null : verdict.disclosure.bootPrewarm,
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
    coldMount: null,
    hudL1: null,
    boxArm: null,
    vsChromeArm: null,
    irVsOldArm: null,
    glDraw: null,
    scroll: null,
  };
}

function frozenArtifactsCopy(artifacts) {
  return {
    prep: artifacts.prep,
    coldMount: artifacts.coldMount,
    hudL1: artifacts.hudL1,
    boxArm: artifacts.boxArm,
    vsChromeArm: artifacts.vsChromeArm,
    irVsOldArm: artifacts.irVsOldArm,
    glDraw: artifacts.glDraw,
    scroll: artifacts.scroll,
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
    schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M1_WINDOW_ORCHESTRATOR_KIND,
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
  const phases = M1_WINDOW_PHASES.map((phase) => ({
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
    schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M1_WINDOW_ORCHESTRATOR_KIND,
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

export async function runM1FormalWindow(options = {}) {
  const plan = buildM1WindowPlan(options);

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
  for (const name of M1_WINDOW_DRIVER_NAMES) {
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
        phase: M1_WINDOW_DRIVER_PHASE_MAP[name],
        code: 'missing-driver',
        driver: name,
        message: `缺少必需驱动 ${name}（阶段 ${M1_WINDOW_DRIVER_PHASE_MAP[name]} 无法执行；只生成计划请使用 dry-run）`,
      });
    }
    driverFns[name] = fn;
  }
  if (missingErrors.length > 0) {
    return buildPreflightFailure(plan, missingErrors);
  }

  const runGeneratedAt = plan.generatedAt !== null ? plan.generatedAt : new Date().toISOString();
  const sm = createM1WindowStateMachine(plan);
  const artifacts = emptyArtifacts();
  const phaseErrors = [];
  const warnings = plan.warnings.slice();
  const ctxBase = { windowId: plan.windowId };

  let outerMeta = null;
  let outerMetaVerification = null;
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

  for (const desc of M1_WINDOW_PHASES) {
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
          artifacts.prep = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'cold-mount') {
        const checked = validateColdMountOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.coldMount = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'hud-l1') {
        const checked = validateHudL1Output(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.hudL1 = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'box') {
        const checked = validateBoxArmOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.boxArm = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'vs-chrome') {
        const checked = validateVsChromeArmOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.vsChromeArm = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'ir-vs-old') {
        const checked = validateIrVsOldArmOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.irVsOldArm = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'gl-draw') {
        const checked = validateGlDrawOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.glDraw = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'scroll') {
        const checked = validateScrollOutput(invoked.value);
        if (!checked.ok) failure = checked.failure;
        else {
          artifacts.scroll = checked.value;
          phaseOk = true;
        }
      } else if (desc.id === 'outer-meta') {
        const verification = verifyM1WindowOuterMeta(invoked.value);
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
    } else if (desc.id === 'bundle-assembly') {
      const assemblyInput = {
        outerMeta,
        generatedAt: runGeneratedAt,
        manifest: artifacts.prep.manifest,
        box: artifacts.boxArm,
        vsChrome: artifacts.vsChromeArm,
        irVsOld: artifacts.irVsOldArm,
        coldMount: artifacts.coldMount,
        hudL1: artifacts.hudL1,
        glDraw: artifacts.glDraw,
        scroll: artifacts.scroll,
        environment: artifacts.prep.environment,
        evidenceLayers: artifacts.prep.evidenceLayers,
        disclosure: artifacts.prep.disclosure,
      };
      let assembled = null;
      try {
        assembled = assembleM1FormalMeasurementBundle(assemblyInput);
      } catch (error) {
        failure = { code: 'bundle-assembly-threw', message: `assembleM1FormalMeasurementBundle 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(assembled) || assembled.ok !== true || !isPlainObject(assembled.bundle) || !isPlainObject(assembled.outerMeta)) {
          const errors = isPlainObject(assembled) && Array.isArray(assembled.errors) ? assembled.errors.slice(0, 24) : [];
          failure = {
            code: 'bundle-assembly-rejected',
            message: `M347 装配拒绝：${errors.map((e) => `${e.code}@${e.path}`).join(', ').slice(0, 1000)}`,
            details: { errors },
          };
        } else {
          bundle = assembled.bundle;
          outerMeta = assembled.outerMeta;
          if (Array.isArray(assembled.warnings)) warnings.push(...assembled.warnings);
          phaseOk = true;
        }
      }
    } else if (desc.id === 'producer') {
      let produced = null;
      try {
        produced = produceM1FormalGateReport({ outerMeta, bundle, generatedAt: runGeneratedAt });
      } catch (error) {
        failure = { code: 'producer-threw', message: `produceM1FormalGateReport 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(produced) || produced.ok !== true || !isPlainObject(produced.report) || !isPlainObject(produced.verdict)) {
          const errors = isPlainObject(produced) && Array.isArray(produced.errors) ? produced.errors.slice(0, 24) : [];
          failure = {
            code: 'producer-rejected',
            message: `M1 producer 拒绝：${errors.map((e) => `${e.code}@${e.path}`).join(', ').slice(0, 1000)}`,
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
        direct = evaluateM1FormalGateReport(report);
      } catch (error) {
        failure = { code: 'evaluator-threw', message: `evaluateM1FormalGateReport 抛错：${safeErrorMessage(error)}` };
      }
      if (failure === null) {
        if (!isPlainObject(direct)) {
          failure = { code: 'evaluator-invalid-verdict', message: 'evaluateM1FormalGateReport 未返回 verdict 对象' };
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
      schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
      kind: M1_WINDOW_ORCHESTRATOR_KIND,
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
    schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M1_WINDOW_ORCHESTRATOR_KIND,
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

export const M1_WINDOW_ORCHESTRATOR = Object.freeze({
  schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  kind: M1_WINDOW_ORCHESTRATOR_KIND,
  planSchemaVersion: M1_WINDOW_PLAN_SCHEMA_VERSION,
  planKind: M1_WINDOW_PLAN_KIND,
  stateSchemaVersion: M1_WINDOW_STATE_SCHEMA_VERSION,
  phases: M1_WINDOW_PHASES,
  phaseIds: M1_WINDOW_PHASE_IDS,
  inWindowPhaseIds: M1_WINDOW_IN_WINDOW_PHASE_IDS,
  driverNames: M1_WINDOW_DRIVER_NAMES,
  driverPhaseMap: M1_WINDOW_DRIVER_PHASE_MAP,
  defaultPhaseTimeoutMs: M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  defaultWindowId: M1_WINDOW_DEFAULT_WINDOW_ID,
  lockedThresholds: LOCKED_THRESHOLDS_VIEW,
});
