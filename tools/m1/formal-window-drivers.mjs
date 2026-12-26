// M373: M1 formal window default driver bindings to the real M1 arm modules.
//
// Why this module exists (M369 orchestrator + M364 M2 precedent + docs/06 §4):
//   M369 (tools/m1/formal-window-orchestrator.mjs) wires the single clean
//   window phase order, state machine and fail-closed report, but its drivers
//   are injectable interfaces only. This module is the DEFAULT binding layer
//   that delegates each M369 driver to the real M1 arm modules / data:
//
//     prepareWindow   -> formal env manifest (M253 validateM1FormalEnvManifest)
//                        + companions environment / evidenceLayers / disclosure
//                        (explicit snapshots, or derived from the M243 mountIR
//                        bundle + M335 official-golden corpus manifest + glDraw
//                        arm counting; every piece validated fail-closed)
//     runColdMountArm -> M243 buildMountirMeasurementBundle(results).coldMount
//                        (or an injected coldMount section / runner)
//     runHudL1Arm     -> M243 buildMountirMeasurementBundle(results).hudL1
//                        (or an injected hudL1 section / runner)
//     runBoxArm       -> raw Chrome DOM box arm (source='chrome-dom-boxes',
//                        formal environment identity bound to the manifest)
//     runVsChromeArm  -> raw official-golden vsChrome arm; when deps.vsChrome
//                        .officialGolden is supplied it delegates to M335
//                        buildOfficialGoldenVsChromeArm (goldenKind='official-golden',
//                        goldenProvenance='official-chrome', env-bound); when
//                        deps.vsChrome.officialGoldenCorpus supplies official
//                        golden evidence + golden/candidate images it computes
//                        per-DPR metrics through M374
//                        computeOfficialGoldenVsChromeMetrics (injected pixelmatch,
//                        optional decodePng) and assembles the arm through M374
//                        buildOfficialGoldenVsChromeArmFromResults (M335
//                        buildOfficialGoldenVsChromeArm), then applies the same
//                        official-golden / corpusHash / source / environment checks
//     runIrVsOldArm   -> raw old-pipeline settled irVsOld arm (env-bound)
//     runGlDrawArm    -> formal glDraw section (4 measured tiers + counting,
//                        threeExcluded=true); the mountIR default derives through
//                        buildMountirMeasurementBundle -> evaluateM1GlArm and
//                        fails closed because the prototype has no backdrop pass
//     runScrollArm    -> formal scroll section (live/prebaked drawMsMean + gpuMs
//                        + frameIntervalP95); the mountIR default derives through
//                        buildM1ScrollSection and fails closed on not-measured nulls
//     readOuterMeta   -> raw outerMeta object / JSON path, read ONCE into a
//                        strict single-read JSON snapshot; clean-window
//                        adjudication (evaluateCleanWindow / 27-field shape /
//                        self-report conflicts) stays with M369's
//                        verifyM1WindowOuterMeta so the driver never computes
//                        window claims
//
// M347 bundle assembly / M1 producer / M1 evaluator stay M369's internal
// phases; this module only supplies the nine driver outputs and never
// fabricates window evidence, measurements, hashes, tier counts or outerMeta.
//
// What this module is / is not
// ----------------------------
//   - Pure Node binding layer: no file writes, no reports/ writes, no lock/slot
//     handling, no Chrome/Playwright launch. The only fs use is the read-only
//     readFileSync() default reader for readOuterMeta JSON paths (injectable
//     via deps.outerMetaReadFile). Creating the drivers never invokes an arm,
//     never reads a file and never touches the filesystem.
//   - Hard-gate thresholds are never inlined here and threshold / window-policy
//     keys are rejected (fail-closed). The drivers reject window claims,
//     not-measured null tiers, non official-golden goldens, cross-arm
//     environment conflicts and malformed shapes instead of filling defaults.
//   - Fail-closed structured errors: every failure throws
//     M1FormalWindowDriverError with { code, driver, details }. M369 records
//     thrown driver errors as driver-threw (message carries the
//     [m1-driver:<code>] prefix) and aborts the window.
//   - Return values are fresh deep-frozen JSON copies built from a strict
//     single-read snapshot (rejecting getters that throw, cycles, non-plain
//     prototypes, dangerous keys, undefined/NaN/Infinity, sparse arrays and
//     extra array properties). Caller inputs are never mutated and returned
//     objects never alias caller objects.
//
// deps contract (unknown / snake_case top-level keys are rejected):
//   {
//     prepare: {
//       manifest: <M1 formal env manifest object | async provider(ctx)>,
//       environment?: <companion environment manifest | async provider(ctx)>,
//       evidenceLayers?: <evidence layers | async provider(ctx)>,
//       disclosure?: <canonical disclosure { tierCounts, dprReadback, golden, glCounting } |
//                    async provider(ctx)>,
//       tierCounts?: <measured tier counts | async provider(ctx)>,
//       dprReadback?: <per-DPR readback | async provider(ctx)>,
//       golden?: <disclosure.golden | async provider(ctx)>,
//       glCounting?: <disclosure.glCounting | async provider(ctx)>
//     },
//     mountir?: { results?: <run-mountir results JSON>, runner?: async (ctx) => results },
//     coldMount?: { section?: <coldMount section>, runner?: async (ctx) => section },
//     hudL1?: { section?: <hudL1 section>, runner?: async (ctx) => section },
//     box?: { arm?: <raw box arm>, runner?: async (ctx) => raw box arm },
//     vsChrome?: {
//       arm?: <raw vsChrome arm>,
//       runner?: async (ctx) => raw vsChrome arm,
//       officialGolden?: { manifest, environment, perDprMetrics },  // M335 builder input
//       officialGoldenCorpus?: {                                    // M374 bridge input
//         manifest: <official golden corpus manifest (goldenKind/goldenProvenance/goldenSource/corpusHash)>,
//         environment: <formal env manifest>,
//         entries: [{ evidence, goldenImage, candidateImage, candidateTextContents? }],
//         pixelmatch: <injected pixelmatch function>,
//         decodePng?: <injected PNG bytes decoder (optional)>
//       }
//     },
//     irVsOld?: { arm?: <raw irVsOld arm>, runner?: async (ctx) => raw irVsOld arm },
//     glDraw?: { section?: <formal glDraw section>, runner?: async (ctx) => section },
//     scroll?: { section?: <formal scroll section>, runner?: async (ctx) => section },
//     outerMeta?: <raw outerMeta object | JSON file path>,
//     outerMetaPath?: <JSON file path>,
//     outerMetaReadFile?: (path) => string
//   }
//   prepare.disclosure and the disclosure part keys (tierCounts/dprReadback/
//   golden/glCounting) are mutually exclusive. When disclosure is omitted it
//   is assembled from the explicit parts or derived from static data:
//   tierCounts/dprReadback from a static deps.mountir.results bundle (the
//   pre-lock prepareWindow never invokes an in-window mountir runner), golden
//   from a static deps.vsChrome.officialGolden.manifest,
//   deps.vsChrome.officialGoldenCorpus.manifest or deps.vsChrome.arm,
//   glCounting from a static deps.glDraw.section.counting or the mountIR
//   bundle. Missing parts reject with prepare-disclosure-incomplete.
//   deps.vsChrome.officialGoldenCorpus entries are passed verbatim to the M374
//   bridge (evidence is buildGoldenEvidenceForAdapter output; images are RGBA
//   { width, height, data } or raw PNG bytes decoded by the injected decodePng;
//   pixelmatch is required because the bridge stays zero-dependency). Bridge
//   rejections (missing candidate image, dimension mismatch, decode failure,
//   malformed evidence, missing scene/DPR, unmeasured ink band) fail closed as
//   official-golden-metrics-invalid; M335 builder rejections fail closed as
//   official-golden-arm-invalid; the resulting arm still passes the shared
//   official-golden / goldenCorpusHash / goldenSource / goldenEnvironment checks.
//   Derived evidenceLayers strings are carried verbatim from the M243 mountIR
//   reference-window builder; a formal window must supply its own explicit
//   evidenceLayers/disclosure wording (this layer never rewrites disclosure
//   text and never fabricates measurements).
//   Each in-window arm section accepts exactly one of its sources; explicit
//   coldMount/hudL1/glDraw/scroll sections or runners take precedence over the
//   shared mountir results, whose runner is invoked at most once per window run
//   (prepareWindow resets the run scope).
//
// Entry point:
//   createM1FormalWindowDrivers(deps) -> frozen mapping with EXACTLY the nine
//   M1_WINDOW_DRIVER_NAMES enumerable keys (so the mapping can be passed
//   straight to buildM1WindowPlan / runM1FormalWindow without unexpected-driver
//   errors).

import { readFileSync } from 'node:fs';

import {
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
} from './formal-window-orchestrator.mjs';
import {
  validateM1FormalEnvManifest,
  assertSameFormalEnv,
} from './formal-env-manifest.mjs';
import { computeM1ExpectedRenderScale } from './formal-gate-schema.mjs';
import { buildMountirMeasurementBundle } from '../mountir/mountir-bundle.mjs';
import {
  M1_BOX_SOURCE,
  M1_GOLDEN_PROVENANCE,
  M1_GOLDEN_KIND,
  M1_IRVSOLD_ARM,
} from './visual-evidence-adapter.mjs';
import {
  M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  validateM1BootPrewarmDisclosure,
} from './boot-prewarm-disclosure.mjs';
import { buildOfficialGoldenVsChromeArm } from './official-golden-capture.mjs';
import {
  computeOfficialGoldenVsChromeMetrics,
  buildOfficialGoldenVsChromeArmFromResults,
} from './official-golden-metrics.mjs';

export const M1_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION = 'audit-m1-formal-window-drivers/1';
export const M1_FORMAL_WINDOW_DRIVERS_KIND = 'audit-m1-formal-window-drivers';
export const M1_FORMAL_WINDOW_DRIVER_NAMES = Object.freeze([...M1_WINDOW_DRIVER_NAMES]);
export const M1_FORMAL_WINDOW_DRIVER_PHASE_MAP = M1_WINDOW_DRIVER_PHASE_MAP;

const FACTORY_NAME = 'createM1FormalWindowDrivers';
const DPR_KEYS = Object.freeze(['1', '2']);
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const TOP_LEVEL_KEYS = Object.freeze([
  'prepare', 'mountir', 'coldMount', 'hudL1', 'box', 'vsChrome', 'irVsOld',
  'glDraw', 'scroll', 'outerMeta', 'outerMetaPath', 'outerMetaReadFile',
]);
const SECTION_KEYS = Object.freeze(['prepare', 'mountir', 'coldMount', 'hudL1', 'box', 'vsChrome', 'irVsOld', 'glDraw', 'scroll']);
const FORBIDDEN_THRESHOLD_KEYS = Object.freeze([
  'thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy',
  'maxLoadPct', 'minSampleCounts', 'requireExclusiveWindow', 'requireOuterMeta', 'approvals',
]);
const PREPARE_KEYS = Object.freeze([
  'manifest', 'environment', 'evidenceLayers', 'disclosure',
  'tierCounts', 'dprReadback', 'golden', 'glCounting',
]);
const PREPARE_DISCLOSURE_PART_KEYS = Object.freeze(['tierCounts', 'dprReadback', 'golden', 'glCounting']);
const MOUNTIR_KEYS = Object.freeze(['results', 'runner']);
const SECTION_ARM_KEYS = Object.freeze({
  coldMount: Object.freeze(['section', 'runner']),
  hudL1: Object.freeze(['section', 'runner']),
  box: Object.freeze(['arm', 'runner']),
  irVsOld: Object.freeze(['arm', 'runner']),
  glDraw: Object.freeze(['section', 'runner']),
  scroll: Object.freeze(['section', 'runner']),
});
const VS_CHROME_KEYS = Object.freeze(['arm', 'runner', 'officialGolden', 'officialGoldenCorpus']);
const OFFICIAL_GOLDEN_KEYS = Object.freeze(['manifest', 'environment', 'perDprMetrics']);
const OFFICIAL_GOLDEN_CORPUS_KEYS = Object.freeze(['manifest', 'environment', 'entries', 'pixelmatch', 'decodePng']);
const OFFICIAL_GOLDEN_CORPUS_REQUIRED_KEYS = Object.freeze(['manifest', 'environment', 'entries', 'pixelmatch']);
const PREPARE_PART_PROVIDER_CODES = Object.freeze({
  tierCounts: 'prepare-tier-counts-provider-threw',
  dprReadback: 'prepare-dpr-readback-provider-threw',
  golden: 'prepare-golden-provider-threw',
  glCounting: 'prepare-gl-counting-provider-threw',
});

const FORBIDDEN_EXEMPTION_KEYS = Object.freeze([
  'capabilities', 'textMode', 'notApplicable', 'sceneKind', 'sceneType',
  'pureVector', 'vectorOnly', 'hasText', 'inkApplicable', 'inkMassApplicable',
]);
const ARM_WINDOW_CLAIM_KEYS = Object.freeze([
  'windowValid', 'exclusiveWindow', 'chromeLockHeld', 'formalWindow', 'formalWindowValid',
]);
const ARM_THRESHOLD_KEYS = Object.freeze(['thresholds', 'windowPolicy', 'policy', 'maxLoadPct']);
const GL_DRAW_TIER_KEYS = Object.freeze([
  'battleNoBackdrop', 'battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop',
]);

const ENVIRONMENT_GPU_SNAKE_ALIASES = Object.freeze({
  unmasked_renderer: 'unmaskedRenderer',
  unmasked_vendor: 'unmaskedVendor',
});
const EVIDENCE_LAYERS_SNAKE_ALIASES = Object.freeze({ estimated_or_inference: 'estimatedOrInference' });
const COLD_MOUNT_SNAKE_ALIASES = Object.freeze({
  frame_ms: 'frameMs', row_t: 'rowT', wall_to_settled: 'wallToSettled', sync_ms: 'syncMs',
});
const HUD_L1_SNAKE_ALIASES = Object.freeze({
  kernel_step: 'kernelStep', measure_text: 'measureText', slot_js_ms: 'slotJsMs',
});
const RAW_BOX_ARM_SNAKE_ALIASES = Object.freeze({
  per_dpr: 'perDpr', max_box_delta: 'maxBoxDelta', rect_diff_count: 'rectDiffCount',
  only_reference: 'onlyReference', only_adapted: 'onlyAdapted', text_mismatches: 'textMismatches',
});
const BOX_METRIC_SNAKE_ALIASES = Object.freeze({
  max_box_delta: 'maxBoxDelta', rect_diff_count: 'rectDiffCount',
  only_reference: 'onlyReference', only_adapted: 'onlyAdapted', text_mismatches: 'textMismatches',
});
const RAW_VSCHROME_ARM_SNAKE_ALIASES = Object.freeze({
  golden_provenance: 'goldenProvenance', golden_kind: 'goldenKind',
  golden_environment: 'goldenEnvironment', golden_source: 'goldenSource',
  golden_corpus_hash: 'goldenCorpusHash', per_dpr: 'perDpr',
  ink_mass: 'inkMass', ink_applicable: 'inkApplicable', ink_mass_applicable: 'inkMassApplicable',
  text_rects_count: 'textRectsCount', evaluated_ink_mass_bands: 'evaluatedInkMassBands',
  text_mismatches: 'textMismatches',
});
const VS_CHROME_METRIC_SNAKE_ALIASES = Object.freeze({
  ink_mass: 'inkMass', ink_applicable: 'inkApplicable', ink_mass_applicable: 'inkMassApplicable',
  text_rects_count: 'textRectsCount', evaluated_ink_mass_bands: 'evaluatedInkMassBands',
  text_mismatches: 'textMismatches',
});
const RAW_IRVSOLD_ARM_SNAKE_ALIASES = Object.freeze({
  per_dpr: 'perDpr', delta_gt4: 'deltaGt4', max_delta: 'maxDelta',
});
const IRVSOLD_METRIC_SNAKE_ALIASES = Object.freeze({ delta_gt4: 'deltaGt4', max_delta: 'maxDelta' });
const GL_DRAW_SNAKE_ALIASES = Object.freeze({
  battle_no_backdrop: 'battleNoBackdrop', battle_two_backdrops: 'battleTwoBackdrops',
  scroll_prebaked_backdrop: 'scrollPrebakedBackdrop', scroll_live_backdrop: 'scrollLiveBackdrop',
});
const GL_COUNTING_SNAKE_ALIASES = Object.freeze({ three_excluded: 'threeExcluded' });
const SCROLL_SNAKE_ALIASES = Object.freeze({
  live_backdrop: 'liveBackdrop', prebaked_backdrop: 'prebakedBackdrop',
  gpu_ms: 'gpuMs', frame_interval_p95: 'frameIntervalP95',
});
const SCROLL_SEGMENT_SNAKE_ALIASES = Object.freeze({ draw_ms_mean: 'drawMsMean' });
const DISCLOSURE_SNAKE_ALIASES = Object.freeze({
  tier_counts: 'tierCounts', dpr_readback: 'dprReadback',
  gl_counting: 'glCounting', golden_kind: 'goldenKind', golden_provenance: 'goldenProvenance',
  boot_prewarm: 'bootPrewarm',
});
const TIER_COUNTS_SNAKE_ALIASES = Object.freeze({
  slot_patch: 'slotPatch', component_local: 'componentLocal',
  dom_fallback: 'domFallback', pinned_l3: 'pinnedL3',
});
const DPR_READBACK_ENTRY_SNAKE_ALIASES = Object.freeze({
  device_pixel_ratio: 'devicePixelRatio', render_scale: 'renderScale',
});
const DISCLOSURE_GOLDEN_SNAKE_ALIASES = Object.freeze({
  golden_kind: 'goldenKind', golden_provenance: 'goldenProvenance',
  golden_source: 'goldenSource', golden_corpus_hash: 'goldenCorpusHash',
});

const SPECIAL_ERROR_CODES = new Set([
  'forbidden-exemption-field', 'window-claim-forbidden', 'threshold-override-rejected',
  'snake-case-alias', 'environment-invalid', 'environment-mismatch',
  'box-source-invalid', 'golden-provenance-invalid', 'golden-kind-missing',
  'golden-kind-invalid', 'golden-corpus-hash-missing', 'official-golden-arm-invalid',
  'ink-unmeasured', 'text-mismatch', 'irvsold-arm-invalid', 'irvsold-not-settled',
  'gl-draw-not-measured', 'gl-three-not-excluded', 'scroll-not-measured',
  'dpr-readback-mismatch', 'prepare-disclosure-incomplete',
]);

// ---------------------------------------------------------------------------
// Structured driver error
// ---------------------------------------------------------------------------

export class M1FormalWindowDriverError extends Error {
  constructor(code, driver, message, details = null) {
    super(`[m1-driver:${code}] ${driver}: ${message}`);
    this.name = 'M1FormalWindowDriverError';
    this.code = code;
    this.driver = driver;
    this.details = details === undefined ? null : details;
  }
}

function driverFail(driver, code, message, details = null) {
  throw new M1FormalWindowDriverError(code, driver, message, details);
}

function invalidDeps(message, details = null) {
  throw new M1FormalWindowDriverError('invalid-deps', FACTORY_NAME, message, details);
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

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegNumber(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegInt(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isPositiveFinite(value) {
  return isFiniteNumber(value) && value > 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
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

function ownFieldSafe(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  try {
    return { present: true, value: obj[key] };
  } catch {
    return { present: true, value: undefined, unreadable: true };
  }
}

// ---------------------------------------------------------------------------
// Strict JSON single-read snapshot (same discipline as M369 cloneStrict)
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
      let protoName = 'unknown';
      try {
        const proto = Object.getPrototypeOf(value);
        protoName = proto === null ? 'null' : (proto && proto.constructor && proto.constructor.name) || 'custom';
      } catch {
        protoName = 'unreadable';
      }
      pushSnapshotError(errors, 'non-plain-object', path || '$', `${path || '$'} 必须为普通对象（收到原型 ${protoName}；拒绝原型继承、Object.create(null) 与类实例）`);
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
  const clone = cloneStrict(value, '', errors, new Set(), 0);
  if (errors.length > 0) return { ok: false, value: null, errors };
  return { ok: true, value: clone, errors };
}

function summarizeSnapshotErrors(errors) {
  return errors.slice(0, 12).map((e) => `${e.code}@${e.path}: ${e.message}`).join('; ').slice(0, 1200);
}

function snapshotValueOrFail(value, driver, code, label) {
  const snap = strictSnapshotJson(value);
  if (!snap.ok) {
    driverFail(
      driver,
      code,
      `${label} 不是严格 JSON 值（拒绝 getter/非有限数/undefined/循环/非普通对象）：${summarizeSnapshotErrors(snap.errors)}`,
      { errors: snap.errors.slice(0, 12) },
    );
  }
  return snap.value;
}

function cloneSnapshotOrFail(value, driver, label) {
  return snapshotValueOrFail(value, driver, 'invalid-output', label);
}

// ---------------------------------------------------------------------------
// Validation error helpers (aggregated, fail-closed)
// ---------------------------------------------------------------------------

function shapeErr(errors, code, path, message) {
  errors.push({ code, path: path === undefined || path === '' ? '$' : path, message });
}

function failFromErrors(driver, label, errors, { fallbackCode = 'invalid-output', details = null } = {}) {
  const special = errors.find((e) => SPECIAL_ERROR_CODES.has(e.code));
  const code = special ? special.code : fallbackCode;
  const summary = errors.slice(0, 6).map((e) => `${e.path}: ${e.message}`).join('; ').slice(0, 1000);
  driverFail(driver, code, `${label}：${summary || 'invalid output'}`, { ...(details || {}), errors: errors.slice(0, 24) });
}

function checkNumberField(obj, key, path, { integer = false, positive = false } = {}, errors) {
  const field = ownFieldSafe(obj, key);
  if (!field.present) {
    shapeErr(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    return null;
  }
  const value = field.value;
  if (typeof value !== 'number') {
    shapeErr(errors, 'invalid-type', path, `${path} 必须为数值（收到 ${describeValue(value)}）`);
    return null;
  }
  if (!Number.isFinite(value)) {
    shapeErr(errors, 'invalid-number', path, `${path} 必须为有限数值（收到 ${describeValue(value)}）`);
    return null;
  }
  if (positive ? !(value > 0) : !(value >= 0)) {
    shapeErr(errors, 'invalid-value', path, `${path} 必须${positive ? ' > 0' : ' >= 0'}（收到 ${value}）`);
    return null;
  }
  if (integer && !Number.isInteger(value)) {
    shapeErr(errors, 'invalid-value', path, `${path} 必须为整数（收到 ${value}）`);
    return null;
  }
  return value;
}

function requirePlainObjectField(obj, key, path, errors, message) {
  const field = ownFieldSafe(obj, key);
  if (!field.present) {
    shapeErr(errors, 'missing-field', path, message ? `${message}（缺少 ${path}）` : `缺少必需字段 ${path}`);
    return null;
  }
  if (!isPlainObject(field.value)) {
    shapeErr(errors, 'invalid-type', path, `${path} 必须为普通对象（收到 ${describeValue(field.value)}）`);
    return null;
  }
  return field.value;
}

function validateNonEmptyStringField(obj, key, path, errors) {
  const field = ownFieldSafe(obj, key);
  if (!field.present) {
    shapeErr(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    return;
  }
  if (!isNonEmptyString(field.value)) {
    shapeErr(errors, 'invalid-type', path, `${path} 必须为非空字符串（收到 ${describeValue(field.value)}）`);
  }
}

function validateSamplesArray(value, path, errors) {
  if (!Array.isArray(value)) {
    shapeErr(errors, 'invalid-type', path, `${path} 必须为非负有限数值数组（收到 ${describeValue(value)}）`);
    return;
  }
  if (value.length === 0) {
    shapeErr(errors, 'invalid-value', path, `${path} 不能为空数组`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!isNonNegNumber(item)) {
      shapeErr(errors, 'invalid-type', `${path}[${i}]`, `${path}[${i}] 必须为非负有限数值（收到 ${describeValue(item)}）`);
      return;
    }
  }
}

function checkForbiddenExemptionKeysTopLevel(obj, basePath, errors) {
  if (!isPlainObject(obj)) return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      shapeErr(errors, 'forbidden-exemption-field', `${basePath}.${key}`, `${basePath}.${key} 禁止携带正式 M1 豁免声明字段`);
    }
  }
}

function checkArmForbiddenKeys(obj, armPath, errors) {
  if (!isPlainObject(obj)) return;
  for (const key of Object.keys(obj)) {
    const p = `${armPath}.${key}`;
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      shapeErr(errors, 'forbidden-exemption-field', p, `${p} 禁止携带正式 M1 豁免声明字段`);
    } else if (ARM_WINDOW_CLAIM_KEYS.includes(key)) {
      shapeErr(errors, 'window-claim-forbidden', p, `${p} 禁止由测量臂自报窗口结论（窗口只用外层 outerMeta 现场复核）`);
    } else if (ARM_THRESHOLD_KEYS.includes(key)) {
      shapeErr(errors, 'threshold-override-rejected', p, `${p} 被拒绝：M1 硬门阈值锁定，不接受臂侧覆盖`);
    }
  }
}

function rejectSnakeAliasesAt(obj, basePath, aliasMap, errors) {
  if (!isPlainObject(obj)) return;
  for (const alias of Object.keys(aliasMap)) {
    if (hasOwn(obj, alias)) {
      shapeErr(
        errors,
        'snake-case-alias',
        `${basePath}.${alias}`,
        `${basePath}.${alias} 使用了 snake_case 别名 ${alias}；只接受 canonical camelCase 字段 ${aliasMap[alias]}`,
      );
    }
  }
}

function requirePerDprValue(raw, armPath, errors) {
  const perDpr = requirePlainObjectField(raw, 'perDpr', `${armPath}.perDpr`, errors, `${armPath} 必须携带按 DPR 分键的实测对象（键 "1"/"2"）`);
  if (!perDpr) return { '1': null, '2': null };
  const out = { '1': null, '2': null };
  for (const dpr of DPR_KEYS) {
    const field = ownFieldSafe(perDpr, dpr);
    if (!field.present) {
      shapeErr(errors, 'missing-dpr', `${armPath}.perDpr.${dpr}`, `${armPath} 缺少 DPR=${dpr} 实测（双测硬要求，拒绝单 DPR 冒充）`);
    } else if (!isPlainObject(field.value)) {
      shapeErr(errors, 'invalid-type', `${armPath}.perDpr.${dpr}`, `${armPath}.perDpr.${dpr} 必须为普通对象（收到 ${describeValue(field.value)}）`);
    } else {
      out[dpr] = field.value;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Environment identity helpers (mirrors formal-env-manifest / M347)
// ---------------------------------------------------------------------------

function gpuFingerprintText(gpu) {
  if (!isPlainObject(gpu)) return '';
  const parts = [];
  for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
    const field = ownFieldSafe(gpu, key);
    if (field.present && isNonEmptyString(field.value)) parts.push(field.value);
  }
  return parts.join(' ');
}

function readEnvIdentity(env) {
  const chrome = ownFieldSafe(env, 'chrome');
  const chromeVersion = chrome.present && isPlainObject(chrome.value)
    ? (() => { const v = ownFieldSafe(chrome.value, 'version'); return v.present && isNonEmptyString(v.value) ? v.value : null; })()
    : null;
  const gpu = ownFieldSafe(env, 'gpu');
  const gpuText = gpu.present && isPlainObject(gpu.value) ? gpuFingerprintText(gpu.value) : '';
  let viewport = null;
  const vp = ownFieldSafe(env, 'viewport');
  if (vp.present && isPlainObject(vp.value)) {
    const w = ownFieldSafe(vp.value, 'width');
    const h = ownFieldSafe(vp.value, 'height');
    if (w.present && isPositiveFinite(w.value) && h.present && isPositiveFinite(h.value)) {
      viewport = { width: w.value, height: h.value };
    }
  }
  let osPlatform = null;
  const osField = ownFieldSafe(env, 'os');
  if (osField.present && isPlainObject(osField.value)) {
    const p = ownFieldSafe(osField.value, 'platform');
    if (p.present && isNonEmptyString(p.value)) osPlatform = p.value;
  }
  if (osPlatform === null) {
    const p = ownFieldSafe(env, 'platform');
    if (p.present && isNonEmptyString(p.value)) osPlatform = p.value;
  }
  let dprs = null;
  const dprsField = ownFieldSafe(env, 'dprs');
  if (dprsField.present && Array.isArray(dprsField.value) && dprsField.value.every((item) => isFiniteNumber(item))) {
    dprs = dprsField.value.map((item) => (item === 0 ? 0 : item)).sort((a, b) => a - b);
  }
  return { chromeVersion, gpuText, viewport, osPlatform, dprs };
}

function sameNumberList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function compareEnvIdentityFields(actual, actualPath, expected, errors, fields) {
  if (fields.includes('chromeVersion') && actual.chromeVersion !== null && expected.chromeVersion !== null
    && actual.chromeVersion !== expected.chromeVersion) {
    shapeErr(errors, 'environment-mismatch', `${actualPath}.chrome.version`, `${actualPath}.chrome.version=${JSON.stringify(actual.chromeVersion)} 与正式 manifest 的 ${JSON.stringify(expected.chromeVersion)} 不一致，拒绝跨环境混用`);
  }
  if (fields.includes('gpuText') && actual.gpuText !== '' && expected.gpuText !== ''
    && actual.gpuText !== expected.gpuText) {
    shapeErr(errors, 'environment-mismatch', `${actualPath}.gpu`, `${actualPath}.gpu 指纹与正式 manifest 不一致（收到 ${JSON.stringify(actual.gpuText)}；基线 ${JSON.stringify(expected.gpuText)}），拒绝跨环境混用`);
  }
  if (fields.includes('osPlatform') && actual.osPlatform !== null && expected.osPlatform !== null
    && actual.osPlatform !== expected.osPlatform) {
    shapeErr(errors, 'environment-mismatch', `${actualPath}.os.platform`, `${actualPath}.os.platform=${JSON.stringify(actual.osPlatform)} 与正式 manifest 的 ${JSON.stringify(expected.osPlatform)} 不一致，拒绝跨环境混用`);
  }
  if (fields.includes('viewport') && actual.viewport !== null && expected.viewport !== null) {
    if (actual.viewport.width !== expected.viewport.width) {
      shapeErr(errors, 'environment-mismatch', `${actualPath}.viewport.width`, `${actualPath}.viewport.width=${actual.viewport.width} 与正式 manifest 的 ${expected.viewport.width} 不一致`);
    }
    if (actual.viewport.height !== expected.viewport.height) {
      shapeErr(errors, 'environment-mismatch', `${actualPath}.viewport.height`, `${actualPath}.viewport.height=${actual.viewport.height} 与正式 manifest 的 ${expected.viewport.height} 不一致`);
    }
  }
  if (fields.includes('dprs') && actual.dprs !== null && expected.dprs !== null && !sameNumberList(actual.dprs, expected.dprs)) {
    shapeErr(errors, 'environment-mismatch', `${actualPath}.dprs`, `${actualPath}.dprs=${JSON.stringify(actual.dprs)} 与正式 manifest 的 ${JSON.stringify(expected.dprs)} 不一致`);
  }
}

function checkFormalArmEnvironment(env, envPath, anchor, label, errors) {
  if (!isPlainObject(env)) {
    shapeErr(errors, 'environment-invalid', envPath, `${envPath} 必须为环境清单对象（收到 ${describeValue(env)}）`);
    return;
  }
  let envCheck;
  try {
    envCheck = validateM1FormalEnvManifest(env);
  } catch (error) {
    shapeErr(errors, 'environment-invalid', envPath, `validateM1FormalEnvManifest 抛错：${safeErrorMessage(error)}`);
    return;
  }
  if (!envCheck || envCheck.ok !== true) {
    const list = envCheck && Array.isArray(envCheck.errors) ? envCheck.errors : [{ path: '$', message: 'invalid environment' }];
    for (const e of list) {
      const sub = e && typeof e.path === 'string' && e.path !== '$' ? `.${e.path}` : '';
      shapeErr(errors, 'environment-invalid', `${envPath}${sub}`, `[${label}] ${e && e.message ? e.message : 'invalid environment'}`);
    }
    return;
  }
  let same;
  try {
    same = assertSameFormalEnv([{ name: 'formal-manifest', env: anchor }, { name: label, env }]);
  } catch (error) {
    shapeErr(errors, 'environment-invalid', envPath, `assertSameFormalEnv 抛错：${safeErrorMessage(error)}`);
    return;
  }
  if (!same || same.ok !== true) {
    const list = same && Array.isArray(same.errors) ? same.errors : [{ message: 'cross-environment conflict' }];
    for (const e of list) {
      shapeErr(errors, 'environment-mismatch', envPath, `[${label}] 跨臂环境冲突：${e && e.message ? e.message : 'cross-environment conflict'}`);
    }
    return;
  }
  compareEnvIdentityFields(readEnvIdentity(env), envPath, readEnvIdentity(anchor), errors, ['viewport', 'dprs']);
}

function validateCompanionEnvironmentValue(env, errors) {
  if (!isPlainObject(env)) {
    shapeErr(errors, 'invalid-type', 'environment', `environment 必须为对象（收到 ${describeValue(env)}）`);
    return;
  }
  checkForbiddenExemptionKeysTopLevel(env, 'environment', errors);
  const chrome = requirePlainObjectField(env, 'chrome', 'environment.chrome', errors);
  if (chrome) validateNonEmptyStringField(chrome, 'version', 'environment.chrome.version', errors);
  const gpu = requirePlainObjectField(env, 'gpu', 'environment.gpu', errors);
  if (gpu) {
    rejectSnakeAliasesAt(gpu, 'environment.gpu', ENVIRONMENT_GPU_SNAKE_ALIASES, errors);
    const unmasked = ownFieldSafe(gpu, 'unmaskedRenderer');
    const renderer = ownFieldSafe(gpu, 'renderer');
    const hasUnmasked = unmasked.present && isNonEmptyString(unmasked.value);
    const hasRenderer = renderer.present && isNonEmptyString(renderer.value);
    if (!hasUnmasked && !hasRenderer) shapeErr(errors, 'missing-field', 'environment.gpu', 'environment.gpu 至少需要非空 unmaskedRenderer 或 renderer');
  }
  const viewport = requirePlainObjectField(env, 'viewport', 'environment.viewport', errors);
  if (viewport) {
    checkNumberField(viewport, 'width', 'environment.viewport.width', { positive: true }, errors);
    checkNumberField(viewport, 'height', 'environment.viewport.height', { positive: true }, errors);
  }
  const dprsField = ownFieldSafe(env, 'dprs');
  if (!dprsField.present) {
    shapeErr(errors, 'missing-field', 'environment.dprs', '缺少必需字段 environment.dprs');
  } else if (!Array.isArray(dprsField.value)) {
    shapeErr(errors, 'invalid-type', 'environment.dprs', 'environment.dprs 必须为数值数组');
  } else {
    const items = dprsField.value;
    let numeric = true;
    for (let i = 0; i < items.length; i += 1) {
      if (!isFiniteNumber(items[i])) {
        shapeErr(errors, 'invalid-type', `environment.dprs[${i}]`, `environment.dprs[${i}] 必须为有限数值`);
        numeric = false;
      }
    }
    if (numeric && (!items.includes(1) || !items.includes(2))) {
      shapeErr(errors, 'invalid-value', 'environment.dprs', 'environment.dprs 必须同时包含 DPR=1 与 DPR=2（双测硬要求）');
    }
  }
}

// ---------------------------------------------------------------------------
// Manifest / evidence layers / disclosure validators
// ---------------------------------------------------------------------------

function validateManifestValue(manifest, errors) {
  let check;
  try {
    check = validateM1FormalEnvManifest(manifest);
  } catch (error) {
    shapeErr(errors, 'invalid-manifest', 'manifest', `validateM1FormalEnvManifest 抛错：${safeErrorMessage(error)}`);
    return;
  }
  const list = check && Array.isArray(check.errors) ? check.errors : [];
  for (const e of list) {
    const sub = e && typeof e.path === 'string' && e.path !== '$' ? `.${e.path}` : '';
    shapeErr(errors, e && e.code ? e.code : 'invalid-manifest', `manifest${sub}`, e && e.message ? e.message : 'invalid manifest');
  }
  const vp = ownFieldSafe(manifest, 'viewport');
  if (!vp.present || !isPlainObject(vp.value)) {
    shapeErr(errors, 'missing-field', 'manifest.viewport', 'manifest 必须锁定 viewport（width/height 正有限数值）');
  } else {
    checkNumberField(vp.value, 'width', 'manifest.viewport.width', { positive: true }, errors);
    checkNumberField(vp.value, 'height', 'manifest.viewport.height', { positive: true }, errors);
  }
  const dprs = ownFieldSafe(manifest, 'dprs');
  if (!dprs.present || !Array.isArray(dprs.value) || !dprs.value.includes(1) || !dprs.value.includes(2)) {
    shapeErr(errors, 'invalid-value', 'manifest.dprs', 'manifest.dprs 必须同时包含 DPR=1 与 DPR=2（双测硬要求）');
  }
}

function validateEvidenceLayersValue(layers, errors) {
  if (!isPlainObject(layers)) {
    shapeErr(errors, 'invalid-type', 'evidenceLayers', `evidenceLayers 必须为对象（收到 ${describeValue(layers)}）`);
    return;
  }
  rejectSnakeAliasesAt(layers, 'evidenceLayers', EVIDENCE_LAYERS_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(layers, 'evidenceLayers', errors);
  for (const key of ['measured', 'estimatedOrInference', 'unverified']) {
    const path = `evidenceLayers.${key}`;
    const field = ownFieldSafe(layers, key);
    if (!field.present) {
      shapeErr(errors, 'missing-field', path, `缺少必需字段 ${path}`);
      continue;
    }
    if (!Array.isArray(field.value)) {
      shapeErr(errors, 'invalid-type', path, `${path} 必须为字符串数组`);
      continue;
    }
    if (key === 'measured' && field.value.length === 0) {
      shapeErr(errors, 'invalid-value', path, `${path} 不能为空数组（正式报告至少需一条实测/代码实证说明）`);
      continue;
    }
    for (let i = 0; i < field.value.length; i += 1) {
      if (!isNonEmptyString(field.value[i])) {
        shapeErr(errors, 'invalid-type', `${path}[${i}]`, `${path}[${i}] 必须为非空字符串`);
        break;
      }
    }
  }
}

function validateDisclosureGolden(golden, basePath, errors) {
  if (!isPlainObject(golden)) {
    shapeErr(errors, 'missing-field', basePath, `缺少必需字段 ${basePath}`);
    return;
  }
  rejectSnakeAliasesAt(golden, basePath, DISCLOSURE_GOLDEN_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(golden, basePath, errors);
  const prov = ownFieldSafe(golden, 'provenance');
  if (!prov.present) {
    shapeErr(errors, 'missing-field', `${basePath}.provenance`, `缺少必需字段 ${basePath}.provenance`);
  } else if (typeof prov.value !== 'string') {
    shapeErr(errors, 'invalid-type', `${basePath}.provenance`, `${basePath}.provenance 必须为字符串`);
  } else if (prov.value !== M1_GOLDEN_PROVENANCE) {
    shapeErr(errors, 'golden-provenance-invalid', `${basePath}.provenance`, `golden 只能溯源原版 Chrome：provenance 必须等于 ${JSON.stringify(M1_GOLDEN_PROVENANCE)}（收到 ${describeValue(prov.value)}）`);
  }
  const kind = ownFieldSafe(golden, 'goldenKind');
  if (!kind.present) {
    shapeErr(errors, 'golden-kind-missing', `${basePath}.goldenKind`, `缺少必需字段 ${basePath}.goldenKind（正式装配要求 goldenKind === ${JSON.stringify(M1_GOLDEN_KIND)}）`);
  } else if (typeof kind.value !== 'string') {
    shapeErr(errors, 'invalid-type', `${basePath}.goldenKind`, `${basePath}.goldenKind 必须为字符串`);
  } else if (kind.value !== M1_GOLDEN_KIND) {
    shapeErr(errors, 'golden-kind-invalid', `${basePath}.goldenKind`, `goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND)}（拒绝 dom-mirror 等合成参考证据，收到 ${describeValue(kind.value)}）`);
  }
  for (const key of ['goldenSource', 'goldenCorpusHash']) {
    const field = ownFieldSafe(golden, key);
    if (field.present && !isNonEmptyString(field.value)) {
      shapeErr(errors, 'invalid-type', `${basePath}.${key}`, `${basePath}.${key} 若提供必须为非空字符串（收到 ${describeValue(field.value)}）`);
    }
  }
}

function validateDisclosureValue(disclosure, manifest, errors) {
  if (!isPlainObject(disclosure)) {
    shapeErr(errors, 'invalid-type', 'disclosure', `disclosure 必须为对象（收到 ${describeValue(disclosure)}）`);
    return;
  }
  rejectSnakeAliasesAt(disclosure, 'disclosure', DISCLOSURE_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(disclosure, 'disclosure', errors);

  const tierField = ownFieldSafe(disclosure, 'tierCounts');
  if (!tierField.present) {
    shapeErr(errors, 'missing-field', 'disclosure.tierCounts', '缺少必需字段 disclosure.tierCounts');
  } else if (!isPlainObject(tierField.value)) {
    shapeErr(errors, 'invalid-type', 'disclosure.tierCounts', 'disclosure.tierCounts 必须为对象');
  } else {
    const tc = tierField.value;
    rejectSnakeAliasesAt(tc, 'disclosure.tierCounts', TIER_COUNTS_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(tc, 'disclosure.tierCounts', errors);
    for (const key of ['slotPatch', 'componentLocal', 'domFallback', 'pinnedL3']) {
      checkNumberField(tc, key, `disclosure.tierCounts.${key}`, { integer: true }, errors);
    }
  }

  const viewportField = ownFieldSafe(manifest, 'viewport');
  const viewport = viewportField.present && isPlainObject(viewportField.value)
    && isPositiveFinite(viewportField.value.width) && isPositiveFinite(viewportField.value.height)
    ? { width: viewportField.value.width, height: viewportField.value.height }
    : null;
  const rbField = ownFieldSafe(disclosure, 'dprReadback');
  if (!rbField.present) {
    shapeErr(errors, 'missing-field', 'disclosure.dprReadback', '缺少必需字段 disclosure.dprReadback');
  } else if (!isPlainObject(rbField.value)) {
    shapeErr(errors, 'invalid-type', 'disclosure.dprReadback', 'disclosure.dprReadback 必须为对象（键 "1"/"2"）');
  } else {
    for (const dpr of DPR_KEYS) {
      const entryPath = `disclosure.dprReadback.${dpr}`;
      const entry = ownFieldSafe(rbField.value, dpr);
      if (!entry.present || !isPlainObject(entry.value)) {
        shapeErr(errors, 'missing-field', entryPath, `缺少必需字段 ${entryPath}`);
        continue;
      }
      rejectSnakeAliasesAt(entry.value, entryPath, DPR_READBACK_ENTRY_SNAKE_ALIASES, errors);
      checkForbiddenExemptionKeysTopLevel(entry.value, entryPath, errors);
      const dprValue = checkNumberField(entry.value, 'devicePixelRatio', `${entryPath}.devicePixelRatio`, {}, errors);
      if (dprValue !== null && dprValue !== Number(dpr)) {
        shapeErr(errors, 'invalid-value', `${entryPath}.devicePixelRatio`, `${entryPath}.devicePixelRatio 必须等于 ${dpr}（收到 ${dprValue}）`);
      }
      const scale = checkNumberField(entry.value, 'renderScale', `${entryPath}.renderScale`, { positive: true }, errors);
      if (scale !== null && viewport !== null) {
        const expected = computeM1ExpectedRenderScale({ dpr: Number(dpr), width: viewport.width, height: viewport.height });
        if (Math.abs(scale - expected) > 1e-6) {
          shapeErr(errors, 'dpr-readback-mismatch', `${entryPath}.renderScale`, `${entryPath}.renderScale 必须等于默认公式 min(2,max(1,dpr))（像素预算 2200000）的 ${expected}（DPR=${dpr}, viewport=${viewport.width}x${viewport.height}，收到 ${scale}）`);
        }
      }
    }
  }

  const goldenField = ownFieldSafe(disclosure, 'golden');
  if (!goldenField.present) {
    shapeErr(errors, 'missing-field', 'disclosure.golden', '缺少必需字段 disclosure.golden');
  } else {
    validateDisclosureGolden(goldenField.value, 'disclosure.golden', errors);
  }

  const glField = ownFieldSafe(disclosure, 'glCounting');
  if (!glField.present) {
    shapeErr(errors, 'missing-field', 'disclosure.glCounting', '缺少必需字段 disclosure.glCounting');
  } else if (!isPlainObject(glField.value)) {
    shapeErr(errors, 'invalid-type', 'disclosure.glCounting', 'disclosure.glCounting 必须为对象');
  } else {
    const gc = glField.value;
    rejectSnakeAliasesAt(gc, 'disclosure.glCounting', GL_COUNTING_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(gc, 'disclosure.glCounting', errors);
    validateNonEmptyStringField(gc, 'source', 'disclosure.glCounting.source', errors);
    validateNonEmptyStringField(gc, 'method', 'disclosure.glCounting.method', errors);
    const three = ownFieldSafe(gc, 'threeExcluded');
    if (!three.present) {
      shapeErr(errors, 'missing-field', 'disclosure.glCounting.threeExcluded', '缺少必需字段 disclosure.glCounting.threeExcluded');
    } else if (typeof three.value !== 'boolean') {
      shapeErr(errors, 'invalid-type', 'disclosure.glCounting.threeExcluded', 'disclosure.glCounting.threeExcluded 必须为布尔值');
    } else if (three.value !== true) {
      shapeErr(errors, 'gl-three-not-excluded', 'disclosure.glCounting.threeExcluded', 'GL 计数必须显式剔除 Three（threeExcluded=true）');
    }
  }

  // M470: disclosure.bootPrewarm 为可选扩展；提供则 fail-closed 校验（缺项/篡改拒绝）。
  const bootField = ownFieldSafe(disclosure, 'bootPrewarm');
  if (bootField.present) {
    if (bootField.unreadable) {
      shapeErr(errors, 'unreadable-field', M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH, `${M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH} 无法读取（getter 抛错）`);
    } else {
      const bootResult = validateM1BootPrewarmDisclosure(bootField.value, {
        basePath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
        source: 'prepare-disclosure',
      });
      if (!bootResult.ok) {
        for (const e of bootResult.errors) shapeErr(errors, e.code, e.path, e.message);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Arm validators (mirror M369 orchestrator + M347 assembly expectations)
// ---------------------------------------------------------------------------

function validateColdMountValue(raw, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'coldMount', `coldMount 必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'coldMount', errors);
  rejectSnakeAliasesAt(raw, 'coldMount', COLD_MOUNT_SNAKE_ALIASES, errors);
  const frame = ownFieldSafe(raw, 'frameMs');
  if (!frame.present) {
    shapeErr(errors, 'missing-field', 'coldMount.frameMs', '缺少必需字段 coldMount.frameMs');
  } else if (typeof frame.value === 'number') {
    checkNumberField(raw, 'frameMs', 'coldMount.frameMs', {}, errors);
  } else if (isPlainObject(frame.value)) {
    checkNumberField(frame.value, 'max', 'coldMount.frameMs.max', {}, errors);
    const samples = ownFieldSafe(frame.value, 'samples');
    if (samples.present) validateSamplesArray(samples.value, 'coldMount.frameMs.samples', errors);
  } else {
    shapeErr(errors, 'invalid-type', 'coldMount.frameMs', `coldMount.frameMs 必须为峰值数值或含 max 的统计对象（收到 ${describeValue(frame.value)}）`);
  }
  checkNumberField(raw, 'rowT', 'coldMount.rowT', {}, errors);
  checkNumberField(raw, 'wallToSettled', 'coldMount.wallToSettled', {}, errors);
  checkNumberField(raw, 'syncMs', 'coldMount.syncMs', {}, errors);
}

function validateHudL1Value(raw, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'hudL1', `hudL1 必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'hudL1', errors);
  rejectSnakeAliasesAt(raw, 'hudL1', HUD_L1_SNAKE_ALIASES, errors);
  checkNumberField(raw, 'kernelStep', 'hudL1.kernelStep', { integer: true }, errors);
  checkNumberField(raw, 'measureText', 'hudL1.measureText', { integer: true }, errors);
  const slotField = ownFieldSafe(raw, 'slotJsMs');
  if (!slotField.present) {
    shapeErr(errors, 'missing-field', 'hudL1.slotJsMs', '缺少必需字段 hudL1.slotJsMs');
  } else if (!isPlainObject(slotField.value)) {
    shapeErr(errors, 'invalid-type', 'hudL1.slotJsMs', `hudL1.slotJsMs 必须为统计对象（median/max/samples，收到 ${describeValue(slotField.value)}）`);
  } else {
    const slot = slotField.value;
    checkNumberField(slot, 'median', 'hudL1.slotJsMs.median', {}, errors);
    checkNumberField(slot, 'max', 'hudL1.slotJsMs.max', {}, errors);
    const samples = ownFieldSafe(slot, 'samples');
    if (!samples.present) {
      shapeErr(errors, 'missing-field', 'hudL1.slotJsMs.samples', '缺少必需字段 hudL1.slotJsMs.samples');
    } else {
      validateSamplesArray(samples.value, 'hudL1.slotJsMs.samples', errors);
    }
  }
}

function validateBoxArmValue(raw, anchor, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'box', `box 臂必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'box', errors);
  rejectSnakeAliasesAt(raw, 'box', RAW_BOX_ARM_SNAKE_ALIASES, errors);
  const sourceField = ownFieldSafe(raw, 'source');
  if (!sourceField.present || sourceField.value !== M1_BOX_SOURCE) {
    shapeErr(errors, 'box-source-invalid', 'box.source', `box 必须来自真实 Chrome DOM 盒测量（source=${JSON.stringify(M1_BOX_SOURCE)}，收到 ${describeValue(sourceField.present ? sourceField.value : undefined)}）`);
  }
  const envField = ownFieldSafe(raw, 'environment');
  if (!envField.present) {
    shapeErr(errors, 'environment-invalid', 'box.environment', 'box 缺少 environment 声明，必须与正式 manifest 同环境（拒绝未声明环境的证据臂）');
  } else {
    checkFormalArmEnvironment(envField.value, 'box.environment', anchor, 'box', errors);
  }
  const perDpr = requirePerDprValue(raw, 'box', errors);
  for (const dpr of DPR_KEYS) {
    const entry = perDpr[dpr];
    if (entry === null) continue;
    const base = `box.perDpr.${dpr}`;
    rejectSnakeAliasesAt(entry, base, BOX_METRIC_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(entry, base, errors);
    checkNumberField(entry, 'maxBoxDelta', `${base}.maxBoxDelta`, {}, errors);
    checkNumberField(entry, 'rectDiffCount', `${base}.rectDiffCount`, { integer: true }, errors);
    checkNumberField(entry, 'onlyReference', `${base}.onlyReference`, { integer: true }, errors);
    checkNumberField(entry, 'onlyAdapted', `${base}.onlyAdapted`, { integer: true }, errors);
    const tm = ownFieldSafe(entry, 'textMismatches');
    if (tm.present) {
      if (!isNonNegInt(tm.value)) {
        shapeErr(errors, 'invalid-metric', `${base}.textMismatches`, `${base}.textMismatches 必须为非负整数（收到 ${describeValue(tm.value)}）`);
      } else if (tm.value > 0) {
        shapeErr(errors, 'text-mismatch', `${base}.textMismatches`, `${base}.textMismatches=${tm.value} > 0（断行文本不一致，拒绝产出测量段）`);
      }
    }
  }
}

function validateVsChromeArmValue(raw, anchor, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'vsChrome', `vsChrome 臂必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'vsChrome', errors);
  rejectSnakeAliasesAt(raw, 'vsChrome', RAW_VSCHROME_ARM_SNAKE_ALIASES, errors);
  const prov = ownFieldSafe(raw, 'goldenProvenance');
  if (!prov.present || prov.value !== M1_GOLDEN_PROVENANCE) {
    shapeErr(errors, 'golden-provenance-invalid', 'vsChrome.goldenProvenance', `golden 只能溯源原版 Chrome：goldenProvenance 必须等于 ${JSON.stringify(M1_GOLDEN_PROVENANCE)}（收到 ${describeValue(prov.present ? prov.value : undefined)}）`);
  }
  const kind = ownFieldSafe(raw, 'goldenKind');
  if (!kind.present) {
    shapeErr(errors, 'golden-kind-missing', 'vsChrome.goldenKind', `缺少显式 goldenKind（正式装配要求 goldenKind === ${JSON.stringify(M1_GOLDEN_KIND)}，dom-mirror 等合成参考证据拒绝）`);
  } else if (typeof kind.value !== 'string' || kind.value !== M1_GOLDEN_KIND) {
    shapeErr(errors, 'golden-kind-invalid', 'vsChrome.goldenKind', `goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND)}（拒绝 dom-mirror 等合成参考证据，收到 ${describeValue(kind.value)}）`);
  }
  const sourceField = ownFieldSafe(raw, 'goldenSource');
  if (!sourceField.present) {
    shapeErr(errors, 'invalid-type', 'vsChrome.goldenSource', 'vsChrome.goldenSource 缺失（正式 official golden 必须携带来源声明；M335 builder 要求 goldenSource 为非空字符串）');
  } else if (!isNonEmptyString(sourceField.value)) {
    shapeErr(errors, 'invalid-type', 'vsChrome.goldenSource', `vsChrome.goldenSource 必须为非空字符串（收到 ${describeValue(sourceField.value)}）`);
  }
  const hashField = ownFieldSafe(raw, 'goldenCorpusHash');
  if (!hashField.present || hashField.value === null || hashField.value === '') {
    shapeErr(errors, 'golden-corpus-hash-missing', 'vsChrome.goldenCorpusHash', 'vsChrome.goldenCorpusHash 缺失/为空/null（正式 official golden 必须携带非空 corpusHash；M335 builder 在 corpus manifest 缺 corpusHash 时输出 null）');
  } else if (!isNonEmptyString(hashField.value)) {
    shapeErr(errors, 'invalid-type', 'vsChrome.goldenCorpusHash', `vsChrome.goldenCorpusHash 必须为非空字符串（收到 ${describeValue(hashField.value)}）`);
  }
  const envField = ownFieldSafe(raw, 'goldenEnvironment');
  if (!envField.present) {
    shapeErr(errors, 'environment-invalid', 'vsChrome.goldenEnvironment', 'vsChrome 缺少 goldenEnvironment 声明，必须与正式 manifest 同环境');
  } else {
    checkFormalArmEnvironment(envField.value, 'vsChrome.goldenEnvironment', anchor, 'vsChrome.goldenEnvironment', errors);
  }
  const perDpr = requirePerDprValue(raw, 'vsChrome', errors);
  for (const dpr of DPR_KEYS) {
    const entry = perDpr[dpr];
    if (entry === null) continue;
    const base = `vsChrome.perDpr.${dpr}`;
    rejectSnakeAliasesAt(entry, base, VS_CHROME_METRIC_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(entry, base, errors);
    checkNumberField(entry, 'paint', `${base}.paint`, {}, errors);
    checkNumberField(entry, 'blob', `${base}.blob`, { integer: true }, errors);
    checkNumberField(entry, 'ink', `${base}.ink`, {}, errors);
    checkNumberField(entry, 'inkMass', `${base}.inkMass`, {}, errors);
    for (const key of ['textRectsCount', 'evaluatedInkMassBands']) {
      const field = ownFieldSafe(entry, key);
      if (!field.present) {
        shapeErr(errors, 'ink-unmeasured', `${base}.${key}`, `${base}.${key} 缺少实测，无法证明 ink/inkMass 已实测（拒绝空表恒 0 冒充）`);
      } else if (!isNonNegInt(field.value)) {
        shapeErr(errors, 'invalid-metric', `${base}.${key}`, `${base}.${key} 必须为非负整数（收到 ${describeValue(field.value)}）`);
      } else if (field.value === 0) {
        shapeErr(errors, 'ink-unmeasured', `${base}.${key}`, `${base}.${key}=0，ink/inkMass 无实测面（正式 M1 禁止豁免）`);
      }
    }
    const tm = ownFieldSafe(entry, 'textMismatches');
    if (tm.present) {
      if (!isNonNegInt(tm.value)) {
        shapeErr(errors, 'invalid-metric', `${base}.textMismatches`, `${base}.textMismatches 必须为非负整数（收到 ${describeValue(tm.value)}）`);
      } else if (tm.value > 0) {
        shapeErr(errors, 'text-mismatch', `${base}.textMismatches`, `${base}.textMismatches=${tm.value} > 0（文字内容不一致，拒绝产出测量段）`);
      }
    }
  }
}

function validateIrVsOldArmValue(raw, anchor, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'irVsOld', `irVsOld 臂必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'irVsOld', errors);
  rejectSnakeAliasesAt(raw, 'irVsOld', RAW_IRVSOLD_ARM_SNAKE_ALIASES, errors);
  const armField = ownFieldSafe(raw, 'arm');
  if (!armField.present || armField.value !== M1_IRVSOLD_ARM) {
    shapeErr(errors, 'irvsold-arm-invalid', 'irVsOld.arm', `irVsOld 必须来自旧管线同引擎对拍臂（arm=${JSON.stringify(M1_IRVSOLD_ARM)}，收到 ${describeValue(armField.present ? armField.value : undefined)}）`);
  }
  const settledField = ownFieldSafe(raw, 'settled');
  if (!settledField.present || settledField.value !== true) {
    shapeErr(errors, 'irvsold-not-settled', 'irVsOld.settled', 'irVsOld 必须为停稳帧测量（settled=true），未停稳帧不得充当内部两臂回归门证据');
  }
  const envField = ownFieldSafe(raw, 'environment');
  if (!envField.present) {
    shapeErr(errors, 'environment-invalid', 'irVsOld.environment', 'irVsOld 缺少 environment 声明，必须与正式 manifest 同环境');
  } else {
    checkFormalArmEnvironment(envField.value, 'irVsOld.environment', anchor, 'irVsOld', errors);
  }
  const perDpr = requirePerDprValue(raw, 'irVsOld', errors);
  for (const dpr of DPR_KEYS) {
    const entry = perDpr[dpr];
    if (entry === null) continue;
    const base = `irVsOld.perDpr.${dpr}`;
    rejectSnakeAliasesAt(entry, base, IRVSOLD_METRIC_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(entry, base, errors);
    checkNumberField(entry, 'deltaGt4', `${base}.deltaGt4`, { integer: true }, errors);
    checkNumberField(entry, 'maxDelta', `${base}.maxDelta`, {}, errors);
  }
}

function validateGlDrawValue(raw, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'glDraw', `glDraw 必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'glDraw', errors);
  rejectSnakeAliasesAt(raw, 'glDraw', GL_DRAW_SNAKE_ALIASES, errors);
  const notMeasured = ownFieldSafe(raw, 'notMeasured');
  for (const key of GL_DRAW_TIER_KEYS) {
    const path = `glDraw.${key}`;
    const field = ownFieldSafe(raw, key);
    if (!field.present) {
      shapeErr(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    } else if (field.value === null) {
      const nm = notMeasured.present && isPlainObject(notMeasured.value) ? ownFieldSafe(notMeasured.value, key) : { present: false };
      const reason = nm.present && isPlainObject(nm.value) && isNonEmptyString(ownFieldSafe(nm.value, 'reason').value)
        ? `（not-measured：${ownFieldSafe(nm.value, 'code').value || 'unknown'}）`
        : '';
      shapeErr(errors, 'gl-draw-not-measured', path, `${path} 为 null（not-measured 不完整臂）；正式 bundle 必须给出四档实测值，拒绝以默认值/0 填充${reason}`);
    } else if (typeof field.value !== 'number') {
      shapeErr(errors, 'invalid-type', path, `${path} 必须为数值（收到 ${describeValue(field.value)}）`);
    } else if (!Number.isFinite(field.value)) {
      shapeErr(errors, 'invalid-number', path, `${path} 必须为有限数值（收到 ${describeValue(field.value)}）`);
    } else if (field.value < 0) {
      shapeErr(errors, 'invalid-value', path, `${path} 必须 >= 0（收到 ${field.value}）`);
    }
  }
  const countingField = ownFieldSafe(raw, 'counting');
  if (countingField.present) {
    if (!isPlainObject(countingField.value)) {
      shapeErr(errors, 'invalid-type', 'glDraw.counting', 'glDraw.counting 若提供必须为对象');
    } else {
      rejectSnakeAliasesAt(countingField.value, 'glDraw.counting', GL_COUNTING_SNAKE_ALIASES, errors);
      checkForbiddenExemptionKeysTopLevel(countingField.value, 'glDraw.counting', errors);
      const three = ownFieldSafe(countingField.value, 'threeExcluded');
      if (three.present) {
        if (typeof three.value !== 'boolean') {
          shapeErr(errors, 'invalid-type', 'glDraw.counting.threeExcluded', 'glDraw.counting.threeExcluded 必须为布尔值');
        } else if (three.value !== true) {
          shapeErr(errors, 'gl-three-not-excluded', 'glDraw.counting.threeExcluded', 'GL 计数必须显式剔除 Three（glDraw.counting.threeExcluded=true）');
        }
      }
    }
  }
}

function validateScrollValue(raw, errors) {
  if (!isPlainObject(raw)) {
    shapeErr(errors, 'invalid-type', 'scroll', `scroll 必须为对象（收到 ${describeValue(raw)}）`);
    return;
  }
  checkArmForbiddenKeys(raw, 'scroll', errors);
  rejectSnakeAliasesAt(raw, 'scroll', SCROLL_SNAKE_ALIASES, errors);
  for (const key of ['liveBackdrop', 'prebakedBackdrop']) {
    const path = `scroll.${key}`;
    const field = ownFieldSafe(raw, key);
    if (!field.present) {
      shapeErr(errors, 'missing-field', path, `缺少必需字段 ${path}`);
      continue;
    }
    if (!isPlainObject(field.value)) {
      shapeErr(errors, 'invalid-type', path, `${path} 必须为对象（收到 ${describeValue(field.value)}）`);
      continue;
    }
    rejectSnakeAliasesAt(field.value, path, SCROLL_SEGMENT_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(field.value, path, errors);
    const meanPath = `${path}.drawMsMean`;
    const mean = ownFieldSafe(field.value, 'drawMsMean');
    if (!mean.present) {
      shapeErr(errors, 'missing-field', meanPath, `缺少必需字段 ${meanPath}`);
    } else if (mean.value === null) {
      shapeErr(errors, 'scroll-not-measured', meanPath, `${meanPath} 为 null（not-measured 不完整臂）；正式 bundle 必须给出实测值`);
    } else if (!isNonNegNumber(mean.value)) {
      shapeErr(errors, 'invalid-type', meanPath, `${meanPath} 必须为非负有限数值（收到 ${describeValue(mean.value)}）`);
    }
  }
  for (const key of ['gpuMs', 'frameIntervalP95']) {
    const path = `scroll.${key}`;
    const field = ownFieldSafe(raw, key);
    if (!field.present) {
      shapeErr(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    } else if (field.value === null) {
      shapeErr(errors, 'scroll-not-measured', path, `${path} 为 null（not-measured）；正式 bundle 必须给出实测值`);
    } else if (!isNonNegNumber(field.value)) {
      shapeErr(errors, 'invalid-type', path, `${path} 必须为非负有限数值（收到 ${describeValue(field.value)}）`);
    }
  }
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
      driverFail(driver, 'threshold-override-rejected', `${label}.${key} 被拒绝：M1 硬门阈值/窗口策略锁定，不接受任何覆盖`);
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
      `缺少 deps.${key} 配置（${driver} 需要注入真实臂输出或采集器；禁止伪造窗口证据/测量数据）`,
    );
  }
  return value;
}

async function resolveMaybeProvider(cfg, key, ctx, providerThrewCode, label) {
  const raw = cfg[key];
  if (typeof raw !== 'function') return raw;
  try {
    return await raw(ctx);
  } catch (error) {
    driverFail('prepareWindow', providerThrewCode, `${label} provider 抛错：${safeErrorMessage(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Shared state / mountIR runner scoping
// ---------------------------------------------------------------------------

function openMountirRunScope(state) {
  if (state.mountirRunOpen === true) return;
  state.mountirRunOpen = true;
  state.mountirResultsCache = null;
  state.mountirBundleCache = null;
}

async function getMountirResults(state, ctx, driver, { allowRunner }) {
  const section = state.sections.mountir;
  if (section === undefined) return null;
  const cfg = readConfigObject(section, driver, 'deps.mountir', MOUNTIR_KEYS, FORBIDDEN_THRESHOLD_KEYS);
  const hasResults = hasOwn(cfg, 'results');
  const hasRunner = hasOwn(cfg, 'runner');
  if (hasResults && hasRunner) {
    driverFail(driver, 'invalid-option', 'deps.mountir 只可提供 results 或 runner 之一（拒绝矛盾来源）');
  }
  if (!hasResults && !hasRunner) {
    driverFail(driver, 'missing-dependency', 'deps.mountir 需要 results 或 runner 之一（run-mountir results JSON 或采集器）');
  }
  if (!allowRunner && !hasResults) return null;
  openMountirRunScope(state);
  if (state.mountirResultsCache !== null) return state.mountirResultsCache;
  let raw;
  if (hasResults) {
    raw = cfg.results;
  } else {
    if (typeof cfg.runner !== 'function') {
      driverFail(driver, 'invalid-option', `deps.mountir.runner 必须为函数（收到 ${describeValue(cfg.runner)}）`);
    }
    try {
      raw = await cfg.runner(ctx);
    } catch (error) {
      driverFail(driver, 'mountir-runner-threw', `deps.mountir.runner 抛错：${safeErrorMessage(error)}`);
    }
  }
  const snap = strictSnapshotJson(raw);
  if (!snap.ok) {
    driverFail(driver, 'invalid-output', `run-mountir results 不是严格 JSON 值：${summarizeSnapshotErrors(snap.errors)}`, {
      errors: snap.errors.slice(0, 12),
    });
  }
  if (!isPlainObject(snap.value)) {
    driverFail(driver, 'invalid-output', `run-mountir results 必须为 JSON 对象（收到 ${describeValue(snap.value)}）`);
  }
  state.mountirResultsCache = deepFreeze(snap.value);
  return state.mountirResultsCache;
}

async function getMountirBundle(state, ctx, driver) {
  const results = await getMountirResults(state, ctx, driver, { allowRunner: true });
  if (results === null) {
    driverFail(driver, 'missing-dependency', '缺少 deps.mountir（run-mountir results 或 runner）；M243 buildMountirMeasurementBundle 无输入');
  }
  if (state.mountirBundleCache !== null) return state.mountirBundleCache;
  let bundle;
  try {
    bundle = buildMountirMeasurementBundle(results);
  } catch (error) {
    driverFail(driver, 'mountir-bundle-failed', `M243 buildMountirMeasurementBundle 拒绝 run-mountir results：${safeErrorMessage(error)}`);
  }
  const snap = strictSnapshotJson(bundle);
  if (!snap.ok) {
    driverFail(driver, 'invalid-output', `M243 mountIR bundle 不是严格 JSON：${summarizeSnapshotErrors(snap.errors)}`, {
      errors: snap.errors.slice(0, 12),
    });
  }
  if (!isPlainObject(snap.value)) {
    driverFail(driver, 'invalid-output', 'M243 mountIR bundle 必须为普通对象');
  }
  state.mountirBundleCache = deepFreeze(snap.value);
  return state.mountirBundleCache;
}

async function resolveSectionArmSource(state, ctx, driver, sectionName, runnerThrewCode, fallback) {
  const section = state.sections[sectionName];
  if (section !== undefined) {
    const keys = SECTION_ARM_KEYS[sectionName];
    const cfg = readConfigObject(section, driver, `deps.${sectionName}`, keys, FORBIDDEN_THRESHOLD_KEYS);
    const present = keys.filter((k) => hasOwn(cfg, k));
    if (present.length === 0) {
      driverFail(driver, 'missing-dependency', `deps.${sectionName} 需要 ${keys.join(' 或 ')} 之一（禁止伪造测量段）`);
    }
    if (present.length > 1) {
      driverFail(driver, 'invalid-option', `deps.${sectionName} 只可提供 ${keys.join(' 或 ')} 之一（收到 ${present.join(', ')}）`);
    }
    let raw;
    if (present[0] === 'runner') {
      if (typeof cfg.runner !== 'function') {
        driverFail(driver, 'invalid-option', `deps.${sectionName}.runner 必须为函数（收到 ${describeValue(cfg.runner)}）`);
      }
      try {
        raw = await cfg.runner(ctx);
      } catch (error) {
        driverFail(driver, runnerThrewCode, `deps.${sectionName}.runner 抛错：${safeErrorMessage(error)}`);
      }
    } else {
      raw = cfg[present[0]];
    }
    return snapshotValueOrFail(raw, driver, 'invalid-output', `deps.${sectionName}.${present[0]}`);
  }
  return fallback();
}

// ---------------------------------------------------------------------------
// Manifest anchor (cross-arm environment binding)
// ---------------------------------------------------------------------------

function requireManifestAnchor(state, driver) {
  if (state.manifestSnapshot !== null) return state.manifestSnapshot;
  const section = state.sections.prepare;
  if (section !== undefined && isPlainObject(section)) {
    const field = ownFieldSafe(section, 'manifest');
    if (field.unreadable) {
      driverFail(driver, 'missing-dependency', '无法读取 deps.prepare.manifest 作为跨臂环境锚点（getter 抛错）');
    }
    if (field.present && isPlainObject(field.value)) {
      const raw = snapshotValueOrFail(field.value, driver, 'prepare-manifest-invalid', 'deps.prepare.manifest');
      if (!isPlainObject(raw)) {
        driverFail(driver, 'prepare-manifest-invalid', `deps.prepare.manifest 必须为正式环境 manifest 对象（收到 ${describeValue(raw)}）`);
      }
      const errors = [];
      validateManifestValue(raw, errors);
      if (errors.length > 0) {
        failFromErrors(driver, 'M1 正式环境 manifest 校验失败', errors, { fallbackCode: 'prepare-manifest-invalid' });
      }
      return raw;
    }
  }
  driverFail(driver, 'missing-dependency', '缺少正式 manifest 环境锚点（视觉臂跨环境校验需要 prepareWindow 先行执行，或静态 deps.prepare.manifest）');
}

// ---------------------------------------------------------------------------
// prepareWindow: manifest + companions (explicit snapshots or real derivation)
// ---------------------------------------------------------------------------

function deriveGoldenFromManifest(manifest) {
  const prov = ownFieldSafe(manifest, 'goldenProvenance');
  const kind = ownFieldSafe(manifest, 'goldenKind');
  const source = ownFieldSafe(manifest, 'goldenSource');
  const hash = ownFieldSafe(manifest, 'corpusHash');
  const golden = {};
  if (prov.present) golden.provenance = prov.value;
  if (kind.present) golden.goldenKind = kind.value;
  if (source.present) golden.goldenSource = source.value;
  if (hash.present && hash.value !== null && hash.value !== undefined) golden.goldenCorpusHash = hash.value;
  return golden;
}

function deriveGoldenFromArm(arm) {
  const prov = ownFieldSafe(arm, 'goldenProvenance');
  const kind = ownFieldSafe(arm, 'goldenKind');
  const source = ownFieldSafe(arm, 'goldenSource');
  const hash = ownFieldSafe(arm, 'goldenCorpusHash');
  const golden = {};
  if (prov.present) golden.provenance = prov.value;
  if (kind.present) golden.goldenKind = kind.value;
  if (source.present) golden.goldenSource = source.value;
  if (hash.present && hash.value !== null && hash.value !== undefined) golden.goldenCorpusHash = hash.value;
  return golden;
}

async function prepareWindowDriver(state, ctx) {
  const driver = 'prepareWindow';
  const cfg = readConfigObject(getSection(state, 'prepare', driver), driver, 'deps.prepare', PREPARE_KEYS, FORBIDDEN_THRESHOLD_KEYS);

  // A new window run starts here: drop the previous run's manifest anchor and
  // mountIR run-scope caches (the in-window runner is never invoked pre-lock).
  state.manifestSnapshot = null;
  state.mountirRunOpen = false;
  state.mountirResultsCache = null;
  state.mountirBundleCache = null;

  const hasDisclosure = hasOwn(cfg, 'disclosure');
  const presentParts = PREPARE_DISCLOSURE_PART_KEYS.filter((k) => hasOwn(cfg, k));
  if (hasDisclosure && presentParts.length > 0) {
    driverFail(driver, 'invalid-option', `deps.prepare.disclosure 与 ${presentParts.join(', ')} 不可同时提供（拒绝矛盾披露来源）`);
  }

  // --- manifest ---
  if (!hasOwn(cfg, 'manifest')) {
    driverFail(driver, 'missing-dependency', 'deps.prepare.manifest 必需（M1 正式环境 manifest：win32 + Chrome 159 + AMD D3D11 + fonts）');
  }
  const manifestRaw = await resolveMaybeProvider(cfg, 'manifest', ctx, 'prepare-manifest-provider-threw', 'deps.prepare.manifest');
  const manifestSnap = snapshotValueOrFail(manifestRaw, driver, 'prepare-manifest-invalid', 'deps.prepare.manifest');
  if (!isPlainObject(manifestSnap)) {
    driverFail(driver, 'prepare-manifest-invalid', `deps.prepare.manifest 必须为正式环境 manifest 对象（收到 ${describeValue(manifestSnap)}）`);
  }
  const manifestErrors = [];
  validateManifestValue(manifestSnap, manifestErrors);
  if (manifestErrors.length > 0) {
    failFromErrors(driver, 'M1 正式环境 manifest 校验失败', manifestErrors, { fallbackCode: 'prepare-manifest-invalid' });
  }
  const manifest = deepFreeze(manifestSnap);
  state.manifestSnapshot = manifest;

  // --- lazy static mountIR bundle (only when a companion must be derived) ---
  let bundleTried = false;
  let staticBundle = null;
  const tryStaticBundle = async () => {
    if (bundleTried) return staticBundle;
    bundleTried = true;
    const section = state.sections.mountir;
    if (section === undefined || !isPlainObject(section)) return null;
    const resultsField = ownFieldSafe(section, 'results');
    if (!resultsField.present || resultsField.value === undefined) return null;
    staticBundle = await getMountirBundle(state, ctx, driver);
    return staticBundle;
  };

  // --- environment ---
  let environmentRaw;
  if (hasOwn(cfg, 'environment')) {
    environmentRaw = await resolveMaybeProvider(cfg, 'environment', ctx, 'prepare-environment-provider-threw', 'deps.prepare.environment');
  } else {
    const bundle = await tryStaticBundle();
    if (bundle === null) {
      driverFail(driver, 'missing-dependency', 'deps.prepare.environment 省略时需提供静态 deps.mountir.results（prepareWindow 在锁外，不得调用窗内 mountir runner）');
    }
    environmentRaw = bundle.environment;
  }
  const envSnap = snapshotValueOrFail(environmentRaw, driver, 'environment-invalid', 'deps.prepare.environment');
  const envErrors = [];
  validateCompanionEnvironmentValue(envSnap, envErrors);
  if (envErrors.length > 0) {
    failFromErrors(driver, '伴生 environment 校验失败', envErrors, { fallbackCode: 'environment-invalid' });
  }
  const envConflictErrors = [];
  compareEnvIdentityFields(
    readEnvIdentity(envSnap),
    'environment',
    readEnvIdentity(manifest),
    envConflictErrors,
    ['chromeVersion', 'gpuText', 'osPlatform', 'viewport', 'dprs'],
  );
  if (envConflictErrors.length > 0) {
    failFromErrors(driver, '伴生 environment 与正式 manifest 环境冲突', envConflictErrors, { fallbackCode: 'environment-mismatch' });
  }

  // --- evidenceLayers ---
  let evidenceRaw;
  if (hasOwn(cfg, 'evidenceLayers')) {
    evidenceRaw = await resolveMaybeProvider(cfg, 'evidenceLayers', ctx, 'prepare-evidence-layers-provider-threw', 'deps.prepare.evidenceLayers');
  } else {
    const bundle = await tryStaticBundle();
    if (bundle === null) {
      driverFail(driver, 'missing-dependency', 'deps.prepare.evidenceLayers 省略时需提供静态 deps.mountir.results（prepareWindow 在锁外，不得调用窗内 mountir runner）');
    }
    evidenceRaw = bundle.evidenceLayers;
  }
  const evidenceSnap = snapshotValueOrFail(evidenceRaw, driver, 'prepare-evidence-layers-invalid', 'deps.prepare.evidenceLayers');
  const evidenceErrors = [];
  validateEvidenceLayersValue(evidenceSnap, evidenceErrors);
  if (evidenceErrors.length > 0) {
    failFromErrors(driver, '伴生 evidenceLayers 校验失败', evidenceErrors, { fallbackCode: 'prepare-evidence-layers-invalid' });
  }

  // --- disclosure ---
  let disclosure;
  if (hasDisclosure) {
    const disclosureRaw = await resolveMaybeProvider(cfg, 'disclosure', ctx, 'prepare-disclosure-provider-threw', 'deps.prepare.disclosure');
    disclosure = snapshotValueOrFail(disclosureRaw, driver, 'prepare-disclosure-invalid', 'deps.prepare.disclosure');
    const disclosureErrors = [];
    validateDisclosureValue(disclosure, manifest, disclosureErrors);
    if (disclosureErrors.length > 0) {
      failFromErrors(driver, '伴生 disclosure 校验失败', disclosureErrors, { fallbackCode: 'prepare-disclosure-invalid' });
    }
  } else {
    const missing = [];

    let tierCounts;
    if (hasOwn(cfg, 'tierCounts')) {
      const raw = await resolveMaybeProvider(cfg, 'tierCounts', ctx, PREPARE_PART_PROVIDER_CODES.tierCounts, 'deps.prepare.tierCounts');
      tierCounts = snapshotValueOrFail(raw, driver, 'prepare-disclosure-invalid', 'deps.prepare.tierCounts');
    } else {
      const bundle = await tryStaticBundle();
      if (bundle !== null && isPlainObject(bundle.disclosure)) {
        const tc = ownFieldSafe(bundle.disclosure, 'tierCounts');
        if (tc.present && isPlainObject(tc.value)) tierCounts = cloneSnapshotOrFail(tc.value, driver, 'mountIR disclosure.tierCounts');
      }
    }
    if (tierCounts === undefined) missing.push('tierCounts');

    let dprReadback;
    if (hasOwn(cfg, 'dprReadback')) {
      const raw = await resolveMaybeProvider(cfg, 'dprReadback', ctx, PREPARE_PART_PROVIDER_CODES.dprReadback, 'deps.prepare.dprReadback');
      dprReadback = snapshotValueOrFail(raw, driver, 'prepare-disclosure-invalid', 'deps.prepare.dprReadback');
    } else {
      const bundle = await tryStaticBundle();
      if (bundle !== null && isPlainObject(bundle.disclosure)) {
        const rb = ownFieldSafe(bundle.disclosure, 'dprReadback');
        if (rb.present && isPlainObject(rb.value)) {
          const rbSnap = cloneSnapshotOrFail(rb.value, driver, 'mountIR disclosure.dprReadback');
          dprReadback = {};
          for (const dpr of DPR_KEYS) {
            const entry = ownFieldSafe(rbSnap, dpr);
            if (!entry.present || !isPlainObject(entry.value)) continue;
            const projected = {};
            for (const key of ['devicePixelRatio', 'renderScale']) {
              const f = ownFieldSafe(entry.value, key);
              if (f.present) projected[key] = f.value;
            }
            dprReadback[dpr] = projected;
          }
        }
      }
    }
    if (dprReadback === undefined) missing.push('dprReadback');

    let golden;
    if (hasOwn(cfg, 'golden')) {
      const raw = await resolveMaybeProvider(cfg, 'golden', ctx, PREPARE_PART_PROVIDER_CODES.golden, 'deps.prepare.golden');
      golden = snapshotValueOrFail(raw, driver, 'prepare-disclosure-invalid', 'deps.prepare.golden');
    } else {
      // Only STATIC official-golden data is read pre-lock; a vsChrome runner
      // must never be invoked out of phase order here.
      const vsSection = state.sections.vsChrome;
      if (vsSection !== undefined && isPlainObject(vsSection)) {
        const og = ownFieldSafe(vsSection, 'officialGolden');
        if (og.present && isPlainObject(og.value)) {
          const goldenManifest = ownFieldSafe(og.value, 'manifest');
          if (goldenManifest.present && isPlainObject(goldenManifest.value)) {
            golden = cloneSnapshotOrFail(deriveGoldenFromManifest(goldenManifest.value), driver, 'derived disclosure.golden');
          }
        } else {
          const corpus = ownFieldSafe(vsSection, 'officialGoldenCorpus');
          if (corpus.present && isPlainObject(corpus.value)) {
            const goldenManifest = ownFieldSafe(corpus.value, 'manifest');
            if (goldenManifest.present && isPlainObject(goldenManifest.value)) {
              golden = cloneSnapshotOrFail(deriveGoldenFromManifest(goldenManifest.value), driver, 'derived disclosure.golden');
            }
          } else {
            const arm = ownFieldSafe(vsSection, 'arm');
            if (arm.present && isPlainObject(arm.value)) {
              golden = cloneSnapshotOrFail(deriveGoldenFromArm(arm.value), driver, 'derived disclosure.golden');
            }
          }
        }
      }
    }
    if (golden === undefined) missing.push('golden');

    let glCounting;
    if (hasOwn(cfg, 'glCounting')) {
      const raw = await resolveMaybeProvider(cfg, 'glCounting', ctx, PREPARE_PART_PROVIDER_CODES.glCounting, 'deps.prepare.glCounting');
      glCounting = snapshotValueOrFail(raw, driver, 'prepare-disclosure-invalid', 'deps.prepare.glCounting');
    } else {
      const glSection = state.sections.glDraw;
      if (glSection !== undefined && isPlainObject(glSection)) {
        const sec = ownFieldSafe(glSection, 'section');
        if (sec.present && isPlainObject(sec.value)) {
          const counting = ownFieldSafe(sec.value, 'counting');
          if (counting.present && isPlainObject(counting.value)) {
            glCounting = cloneSnapshotOrFail(counting.value, driver, 'derived disclosure.glCounting');
          }
        }
      }
      if (glCounting === undefined) {
        const bundle = await tryStaticBundle();
        if (bundle !== null && isPlainObject(bundle.disclosure)) {
          const gc = ownFieldSafe(bundle.disclosure, 'glCounting');
          if (gc.present && isPlainObject(gc.value)) glCounting = cloneSnapshotOrFail(gc.value, driver, 'mountIR disclosure.glCounting');
        }
      }
    }
    if (glCounting === undefined) missing.push('glCounting');

    if (missing.length > 0) {
      driverFail(
        driver,
        'prepare-disclosure-incomplete',
        `deps.prepare.disclosure 省略时需要显式分项或静态真实来源；缺少披露分项：${missing.join(', ')}（拒绝用缺省值/伪造 underlying 数据）`,
        { missing },
      );
    }
    disclosure = { tierCounts, dprReadback, golden, glCounting };
    const disclosureErrors = [];
    validateDisclosureValue(disclosure, manifest, disclosureErrors);
    if (disclosureErrors.length > 0) {
      failFromErrors(driver, '伴生 disclosure 校验失败', disclosureErrors, { fallbackCode: 'prepare-disclosure-invalid' });
    }
  }

  const out = {
    manifest,
    environment: envSnap,
    evidenceLayers: evidenceSnap,
    disclosure,
  };
  const finalSnap = strictSnapshotJson(out);
  if (!finalSnap.ok || !isPlainObject(finalSnap.value)) {
    driverFail(driver, 'invalid-output', `prepareWindow 输出不是严格 JSON：${summarizeSnapshotErrors(finalSnap.errors)}`, {
      errors: finalSnap.errors.slice(0, 12),
    });
  }
  return deepFreeze(finalSnap.value);
}

// ---------------------------------------------------------------------------
// In-window mountIR / glDraw / scroll drivers
// ---------------------------------------------------------------------------

async function coldMountArmDriver(state, ctx) {
  const driver = 'runColdMountArm';
  const raw = await resolveSectionArmSource(state, ctx, driver, 'coldMount', 'cold-mount-runner-threw', async () => {
    const bundle = await getMountirBundle(state, ctx, driver);
    if (!isPlainObject(bundle.coldMount)) {
      driverFail(driver, 'invalid-output', 'M243 mountIR bundle 缺少 coldMount 段');
    }
    return cloneSnapshotOrFail(bundle.coldMount, driver, 'mountIR bundle.coldMount');
  });
  const errors = [];
  validateColdMountValue(raw, errors);
  if (errors.length > 0) failFromErrors(driver, 'coldMount 测量段校验失败', errors);
  return deepFreeze(raw);
}

async function hudL1ArmDriver(state, ctx) {
  const driver = 'runHudL1Arm';
  const raw = await resolveSectionArmSource(state, ctx, driver, 'hudL1', 'hud-l1-runner-threw', async () => {
    const bundle = await getMountirBundle(state, ctx, driver);
    if (!isPlainObject(bundle.hudL1)) {
      driverFail(driver, 'invalid-output', 'M243 mountIR bundle 缺少 hudL1 段');
    }
    return cloneSnapshotOrFail(bundle.hudL1, driver, 'mountIR bundle.hudL1');
  });
  const errors = [];
  validateHudL1Value(raw, errors);
  if (errors.length > 0) failFromErrors(driver, 'hudL1 测量段校验失败', errors);
  return deepFreeze(raw);
}

async function glDrawArmDriver(state, ctx) {
  const driver = 'runGlDrawArm';
  const raw = await resolveSectionArmSource(state, ctx, driver, 'glDraw', 'gl-draw-runner-threw', async () => {
    const bundle = await getMountirBundle(state, ctx, driver);
    if (bundle.glDraw === null || bundle.glDraw === undefined) {
      driverFail(
        driver,
        'gl-draw-not-measured',
        'M336 mountIR glDraw 臂未采集（results.m1GlArm 缺失或 evaluateM1GlArm 未产出 section）；正式 bundle 需要四档实测值，拒绝以默认值/0 填充',
      );
    }
    if (!isPlainObject(bundle.glDraw)) {
      driverFail(driver, 'invalid-output', 'M243 mountIR bundle.glDraw 必须为对象或 null');
    }
    return cloneSnapshotOrFail(bundle.glDraw, driver, 'mountIR bundle.glDraw');
  });
  const errors = [];
  validateGlDrawValue(raw, errors);
  if (errors.length > 0) failFromErrors(driver, 'glDraw 测量段校验失败', errors);
  return deepFreeze(raw);
}

async function scrollArmDriver(state, ctx) {
  const driver = 'runScrollArm';
  const raw = await resolveSectionArmSource(state, ctx, driver, 'scroll', 'scroll-runner-threw', async () => {
    const bundle = await getMountirBundle(state, ctx, driver);
    if (bundle.scroll === null || bundle.scroll === undefined) {
      driverFail(
        driver,
        'scroll-not-measured',
        'M336 mountIR scroll 臂未采集（results.scroll 缺失或 buildM1ScrollSection 未产出 section）；正式 bundle 需要 live/prebaked drawMsMean 实测值',
      );
    }
    if (!isPlainObject(bundle.scroll)) {
      driverFail(driver, 'invalid-output', 'M243 mountIR bundle.scroll 必须为对象或 null');
    }
    return cloneSnapshotOrFail(bundle.scroll, driver, 'mountIR bundle.scroll');
  });
  const errors = [];
  validateScrollValue(raw, errors);
  if (errors.length > 0) failFromErrors(driver, 'scroll 测量段校验失败', errors);
  return deepFreeze(raw);
}

// ---------------------------------------------------------------------------
// Visual evidence drivers (box / vsChrome / irVsOld) bound to the manifest
// ---------------------------------------------------------------------------

async function resolveVisualArmSource(state, ctx, driver, sectionName, keys, runnerThrewCode) {
  const section = getSection(state, sectionName, driver);
  const cfg = readConfigObject(section, driver, `deps.${sectionName}`, keys, FORBIDDEN_THRESHOLD_KEYS);
  const present = keys.filter((k) => hasOwn(cfg, k));
  if (present.length === 0) {
    driverFail(driver, 'missing-dependency', `deps.${sectionName} 需要 ${keys.join(' 或 ')} 之一（禁止伪造臂数据）`);
  }
  if (present.length > 1) {
    driverFail(driver, 'invalid-option', `deps.${sectionName} 只可提供 ${keys.join(' 或 ')} 之一（收到 ${present.join(', ')}）`);
  }
  if (present[0] === 'runner') {
    if (typeof cfg.runner !== 'function') {
      driverFail(driver, 'invalid-option', `deps.${sectionName}.runner 必须为函数（收到 ${describeValue(cfg.runner)}）`);
    }
    let raw;
    try {
      raw = await cfg.runner(ctx);
    } catch (error) {
      driverFail(driver, runnerThrewCode, `deps.${sectionName}.runner 抛错：${safeErrorMessage(error)}`);
    }
    return { source: 'runner', raw };
  }
  return { source: present[0], raw: cfg[present[0]] };
}

async function boxArmDriver(state, ctx) {
  const driver = 'runBoxArm';
  const { raw: rawInput } = await resolveVisualArmSource(state, ctx, driver, 'box', SECTION_ARM_KEYS.box, 'box-runner-threw');
  const raw = snapshotValueOrFail(rawInput, driver, 'invalid-output', 'deps.box.arm');
  const anchor = requireManifestAnchor(state, driver);
  const errors = [];
  validateBoxArmValue(raw, anchor, errors);
  if (errors.length > 0) failFromErrors(driver, 'box 臂校验失败', errors);
  return deepFreeze(raw);
}

async function irVsOldArmDriver(state, ctx) {
  const driver = 'runIrVsOldArm';
  const { raw: rawInput } = await resolveVisualArmSource(state, ctx, driver, 'irVsOld', SECTION_ARM_KEYS.irVsOld, 'ir-vs-old-runner-threw');
  const raw = snapshotValueOrFail(rawInput, driver, 'invalid-output', 'deps.irVsOld.arm');
  const anchor = requireManifestAnchor(state, driver);
  const errors = [];
  validateIrVsOldArmValue(raw, anchor, errors);
  if (errors.length > 0) failFromErrors(driver, 'irVsOld 臂校验失败', errors);
  return deepFreeze(raw);
}

async function buildOfficialGoldenCandidate(state, ctx, driver, officialGolden) {
  const ogCfg = readConfigObject(officialGolden, driver, 'deps.vsChrome.officialGolden', OFFICIAL_GOLDEN_KEYS, FORBIDDEN_THRESHOLD_KEYS);
  for (const key of OFFICIAL_GOLDEN_KEYS) {
    if (!hasOwn(ogCfg, key)) {
      driverFail(driver, 'missing-dependency', `deps.vsChrome.officialGolden 需要 ${key}（M335 buildOfficialGoldenVsChromeArm 输入：manifest/environment/perDprMetrics）`);
    }
  }
  const manifest = snapshotValueOrFail(ogCfg.manifest, driver, 'official-golden-arm-invalid', 'deps.vsChrome.officialGolden.manifest');
  const environment = snapshotValueOrFail(ogCfg.environment, driver, 'official-golden-arm-invalid', 'deps.vsChrome.officialGolden.environment');
  const perDprMetrics = snapshotValueOrFail(ogCfg.perDprMetrics, driver, 'official-golden-arm-invalid', 'deps.vsChrome.officialGolden.perDprMetrics');
  let arm;
  try {
    arm = buildOfficialGoldenVsChromeArm({ manifest, environment, perDprMetrics });
  } catch (error) {
    driverFail(driver, 'official-golden-arm-invalid', `M335 buildOfficialGoldenVsChromeArm 拒绝输入：${safeErrorMessage(error)}`);
  }
  return snapshotValueOrFail(arm, driver, 'invalid-output', 'M335 buildOfficialGoldenVsChromeArm 输出');
}

async function buildOfficialGoldenCorpusCandidate(driver, officialGoldenCorpus) {
  const cfg = readConfigObject(
    officialGoldenCorpus,
    driver,
    'deps.vsChrome.officialGoldenCorpus',
    OFFICIAL_GOLDEN_CORPUS_KEYS,
    FORBIDDEN_THRESHOLD_KEYS,
  );
  for (const key of OFFICIAL_GOLDEN_CORPUS_REQUIRED_KEYS) {
    if (!hasOwn(cfg, key)) {
      driverFail(
        driver,
        'missing-dependency',
        `deps.vsChrome.officialGoldenCorpus 需要 ${key}（M374 official golden 指标桥输入：manifest/environment/entries + 注入 pixelmatch；decodePng 可选）`,
      );
    }
  }
  if (typeof cfg.pixelmatch !== 'function') {
    driverFail(driver, 'invalid-option', `deps.vsChrome.officialGoldenCorpus.pixelmatch 必须为注入的 pixelmatch 函数（收到 ${describeValue(cfg.pixelmatch)}）`);
  }
  if (hasOwn(cfg, 'decodePng') && typeof cfg.decodePng !== 'function') {
    driverFail(driver, 'invalid-option', `deps.vsChrome.officialGoldenCorpus.decodePng 若提供必须为函数（收到 ${describeValue(cfg.decodePng)}）`);
  }
  let entriesOk = false;
  try {
    entriesOk = Array.isArray(cfg.entries) && cfg.entries.length > 0;
  } catch {
    entriesOk = false;
  }
  if (!entriesOk) {
    driverFail(
      driver,
      'invalid-option',
      'deps.vsChrome.officialGoldenCorpus.entries 必须为非空数组（每项为 M374 entry：{ evidence, goldenImage, candidateImage, candidateTextContents? }，每个 scene+DPR 一条）',
    );
  }
  const manifest = snapshotValueOrFail(cfg.manifest, driver, 'official-golden-arm-invalid', 'deps.vsChrome.officialGoldenCorpus.manifest');
  const environment = snapshotValueOrFail(cfg.environment, driver, 'official-golden-arm-invalid', 'deps.vsChrome.officialGoldenCorpus.environment');
  const metricsOptions = {
    entries: cfg.entries,
    pixelmatch: cfg.pixelmatch,
  };
  if (hasOwn(cfg, 'decodePng')) metricsOptions.decodePng = cfg.decodePng;
  let computed;
  try {
    computed = computeOfficialGoldenVsChromeMetrics(metricsOptions);
  } catch (error) {
    driverFail(
      driver,
      'official-golden-metrics-invalid',
      `M374 official golden 指标桥拒绝 officialGoldenCorpus 输入：${safeErrorMessage(error)}`,
    );
  }
  let arm;
  try {
    arm = buildOfficialGoldenVsChromeArmFromResults({ manifest, environment, results: computed.results });
  } catch (error) {
    driverFail(driver, 'official-golden-arm-invalid', `M335 buildOfficialGoldenVsChromeArm 拒绝输入：${safeErrorMessage(error)}`);
  }
  return snapshotValueOrFail(arm, driver, 'invalid-output', 'M374/M335 official-golden 指标桥臂输出');
}

async function vsChromeArmDriver(state, ctx) {
  const driver = 'runVsChromeArm';
  const { source, raw: rawInput } = await resolveVisualArmSource(state, ctx, driver, 'vsChrome', VS_CHROME_KEYS, 'vs-chrome-runner-threw');
  let raw;
  if (source === 'officialGolden') {
    raw = await buildOfficialGoldenCandidate(state, ctx, driver, rawInput);
  } else if (source === 'officialGoldenCorpus') {
    raw = await buildOfficialGoldenCorpusCandidate(driver, rawInput);
  } else {
    raw = snapshotValueOrFail(rawInput, driver, 'invalid-output', `deps.vsChrome.${source}`);
  }
  const anchor = requireManifestAnchor(state, driver);
  const errors = [];
  validateVsChromeArmValue(raw, anchor, errors);
  if (errors.length > 0) failFromErrors(driver, 'vsChrome 臂校验失败', errors);
  return deepFreeze(raw);
}

// ---------------------------------------------------------------------------
// readOuterMeta: raw object / JSON path, strict single-read snapshot
// ---------------------------------------------------------------------------

const defaultOuterMetaReadFile = (filePath) => readFileSync(filePath, 'utf8');

function readOuterMetaFromPath(state, filePath, driver) {
  let text;
  try {
    text = state.outerMetaReadFile(filePath);
  } catch (error) {
    driverFail(driver, 'outer-meta-read-failed', `读取 outerMeta JSON 失败（${JSON.stringify(filePath)}）：${safeErrorMessage(error)}`);
  }
  if (typeof text !== 'string') {
    driverFail(driver, 'outer-meta-read-failed', `outerMeta reader 必须返回 JSON 文本字符串（收到 ${describeValue(text)}）`);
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

export function createM1FormalWindowDrivers(deps = {}) {
  const source = deps === undefined ? {} : deps;
  if (!isPlainObject(source)) invalidDeps(`deps 必须为普通对象（收到 ${describeValue(deps)}）`);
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
  let outerMetaReadFile;
  for (const key of keys) {
    if (!TOP_LEVEL_KEYS.includes(key)) {
      if (FORBIDDEN_THRESHOLD_KEYS.includes(key)) {
        invalidDeps(`deps.${key} 被拒绝：M1 硬门阈值/窗口策略锁定，不接受任何覆盖`);
      }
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
      continue;
    }
    if (key === 'outerMetaReadFile') {
      if (typeof value !== 'function') invalidDeps('deps.outerMetaReadFile 若提供必须为函数');
      outerMetaReadFile = value;
    }
  }
  if (outerMeta !== undefined && outerMetaPath !== undefined) {
    invalidDeps('deps.outerMeta 与 deps.outerMetaPath 只能提供其一（拒绝矛盾 outerMeta 来源）');
  }

  const state = {
    sections: Object.freeze({ ...sections }),
    outerMeta,
    outerMetaPath,
    outerMetaReadFile: outerMetaReadFile === undefined ? defaultOuterMetaReadFile : outerMetaReadFile,
    manifestSnapshot: null,
    mountirRunOpen: false,
    mountirResultsCache: null,
    mountirBundleCache: null,
  };

  const drivers = {
    prepareWindow: (ctx) => prepareWindowDriver(state, ctx),
    runColdMountArm: (ctx) => coldMountArmDriver(state, ctx),
    runHudL1Arm: (ctx) => hudL1ArmDriver(state, ctx),
    runBoxArm: (ctx) => boxArmDriver(state, ctx),
    runVsChromeArm: (ctx) => vsChromeArmDriver(state, ctx),
    runIrVsOldArm: (ctx) => irVsOldArmDriver(state, ctx),
    runGlDrawArm: (ctx) => glDrawArmDriver(state, ctx),
    runScrollArm: (ctx) => scrollArmDriver(state, ctx),
    readOuterMeta: () => readOuterMetaDriver(state),
  };
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    if (typeof drivers[name] !== 'function') invalidDeps(`内部错误：缺少驱动 ${name}`);
  }
  return Object.freeze(drivers);
}

export const M1_FORMAL_WINDOW_DRIVERS = Object.freeze({
  schemaVersion: M1_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION,
  kind: M1_FORMAL_WINDOW_DRIVERS_KIND,
  driverNames: M1_FORMAL_WINDOW_DRIVER_NAMES,
  driverPhaseMap: M1_FORMAL_WINDOW_DRIVER_PHASE_MAP,
  goldenKind: M1_GOLDEN_KIND,
  goldenProvenance: M1_GOLDEN_PROVENANCE,
  boxSource: M1_BOX_SOURCE,
  irVsOldArm: M1_IRVSOLD_ARM,
  mountirSections: Object.freeze(['coldMount', 'hudL1', 'glDraw', 'scroll']),
});
