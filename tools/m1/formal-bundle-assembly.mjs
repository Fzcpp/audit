// M347: assemble the M1 formal measurement bundle (audit-m1-measurement-bundle/1)
// from the visual-evidence arms, mountIR sections, glDraw/scroll arms and the
// wrapper outerMeta (M334 survey G5).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// Input (canonical camelCase keys only; snake_case aliases are rejected):
//   outerMeta        raw clean-window metadata from tools/bench-baseline/wrapper.mjs
//                    (consumed and passed through unchanged; evaluateCleanWindow is
//                    used ONLY to detect self-report conflicts, never to recompute
//                    or write a windowValid claim into the bundle)
//   generatedAt?     bundle timestamp (must be parseable when provided; defaults to now)
//   manifest         binding formal environment manifest (win32 Chrome 159 + AMD D3D11
//                    + fonts); every arm environment and the companion environment must
//                    carry the same environment fingerprint
//   visual evidence  EITHER raw adapter arms `box` + `vsChrome` + `irVsOld` (normalized
//                    through tools/m1/visual-evidence-adapter.mjs) OR `visualEvidence`
//                    (an adapter result carrying measurements + disclosure.golden)
//                    - vsChrome arm / adapter result golden MUST declare the explicit
//                      convention goldenKind === 'official-golden' (dom-mirror rejected)
//                    - must never be mixed (duplicate source => reject)
//   mountIR sections `coldMount` + `hudL1` (top level, or inside a `mountir` container
//                    together with `glDraw`/`scroll`; duplicated source => reject)
//   glDraw / scroll  formal arm sections; incomplete arms (null not-measured tiers)
//                    are rejected fail-closed instead of being filled with defaults
//   companions       `environment`, `evidenceLayers`, `disclosure` (required; the
//                    disclosure.golden.goldenKind must be 'official-golden', tierCounts,
//                    dprReadback and glCounting.threeExcluded===true validated)
//
// Output: { ok, schemaVersion, bundleSchemaVersion, bundle, outerMeta, errors, warnings }
//   - bundle has the canonical audit-m1-measurement-bundle/1 fields the producer/schema
//     expect (schemaVersion, generatedAt, environment, evidenceLayers, disclosure and the
//     7 measurement sections); outerMeta is returned separately for --outer-meta.
//   - Any missing/malformed arm, non-finite number, prototype-inherited or null-prototype
//     object, throwing getter, snake_case alias, duplicate input source, cross-environment
//     fingerprint mismatch, non official-golden goldenKind, or outerMeta self-report
//     conflict rejects fail-closed: bundle/outerMeta are null and errors are structured.
//   - The returned result, bundle and outerMeta are deep-frozen independent copies; inputs
//     are never mutated. No defaults or fabricated numeric values are ever substituted.

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import { normalizeVisualEvidence } from './visual-evidence-adapter.mjs';
import { validateM1FormalEnvManifest } from './formal-env-manifest.mjs';
import {
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
  M1_FORMAL_MILESTONE,
  validateM1ReportSchema,
  computeM1ExpectedRenderScale,
} from './formal-gate-schema.mjs';
import {
  M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  normalizeM1MeasurementBundle,
} from './formal-gate-producer.mjs';
import {
  M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
  validateM1BootPrewarmDisclosure,
} from './boot-prewarm-disclosure.mjs';

export const M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION = 'audit-m1-bundle-assembly/1';
export const M1_BUNDLE_ASSEMBLY_KIND = 'audit-m1-bundle-assembly';
export const M1_GOLDEN_KIND_OFFICIAL = 'official-golden';
export const M1_GOLDEN_PROVENANCE_OFFICIAL = 'official-chrome';

export const M1_ASSEMBLY_SECTION_NAMES = Object.freeze(['coldMount', 'hudL1', 'glDraw', 'scroll']);
export const M1_ASSEMBLY_ROOT_KEYS = Object.freeze([
  'outerMeta',
  'generatedAt',
  'manifest',
  'visualEvidence',
  'box',
  'vsChrome',
  'irVsOld',
  'mountir',
  'coldMount',
  'hudL1',
  'glDraw',
  'scroll',
  'environment',
  'evidenceLayers',
  'disclosure',
]);
export const M1_ASSEMBLY_VISUAL_ARM_NAMES = Object.freeze(['box', 'vsChrome', 'irVsOld']);
export const M1_ASSEMBLY_VISUAL_EVIDENCE_SCHEMA_VERSION = 'audit-m1-visual-evidence/1';
export const M1_ASSEMBLY_VISUAL_EVIDENCE_KIND = 'audit-m1-visual-evidence';

// Report-level exemption declarations forbidden in a formal M1 report
// (mirrors tools/m1/formal-gate-producer.mjs FORBIDDEN_EXEMPTION_KEYS).
const FORBIDDEN_EXEMPTION_KEYS = Object.freeze([
  'capabilities',
  'textMode',
  'notApplicable',
  'sceneKind',
  'sceneType',
  'pureVector',
  'vectorOnly',
  'hasText',
  'inkApplicable',
  'inkMassApplicable',
]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CLONE_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;

const ROOT_SNAKE_ALIASES = Object.freeze({
  outer_meta: 'outerMeta',
  generated_at: 'generatedAt',
  visual_evidence: 'visualEvidence',
  vs_chrome: 'vsChrome',
  ir_vs_old: 'irVsOld',
  cold_mount: 'coldMount',
  hud_l1: 'hudL1',
  gl_draw: 'glDraw',
  evidence_layers: 'evidenceLayers',
  mount_ir: 'mountir',
});

const MOUNTIR_SNAKE_ALIASES = Object.freeze({
  cold_mount: 'coldMount',
  hud_l1: 'hudL1',
  gl_draw: 'glDraw',
});

const OUTER_META_SNAKE_ALIASES = Object.freeze({
  window_valid: 'windowValid',
  exclusive_window: 'exclusiveWindow',
  chrome_lock_held: 'chromeLockHeld',
  formal_window: 'formalWindow',
  formal_window_valid: 'formalWindowValid',
  exclusive_window_valid: 'exclusiveWindowValid',
  window_valid_failed_checks: 'windowValidFailedChecks',
  window_valid_checks: 'windowValidChecks',
  lock_held_throughout: 'lockHeldThroughout',
  lock_held_throughout_outer_run: 'lockHeldThroughoutOuterRun',
  lock_created_by_wrapper: 'lockCreatedByWrapper',
  lock_missing_during_run_count: 'lockMissingDuringRunCount',
  outer_lock_missing_count: 'outerLockMissingCount',
  lock_released: 'lockReleased',
  lock_exists_after_release: 'lockExistsAfterRelease',
  script_exit_code: 'scriptExitCode',
  page_errors_total: 'pageErrorsTotal',
  contexts_open_at_end: 'contextsOpenAtEnd',
  open_contexts_after_close: 'openContextsAfterClose',
  context_leak_max: 'contextLeakMax',
  context_tracking_valid: 'contextTrackingValid',
  foreign_chrome_max: 'foreignChromeMax',
  foreign_accounting_consistent: 'foreignAccountingConsistent',
  pre_chrome_count: 'preChromeCount',
  post_chrome_count: 'postChromeCount',
  slots_before_lock: 'slotsBeforeLock',
  pre_slots_before_lock: 'preSlotsBeforeLock',
  post_slots_before_release: 'postSlotsBeforeRelease',
  drain_timed_out: 'drainTimedOut',
  probes_pass: 'probesPass',
  all_loads_ok: 'allLoadsOk',
  max_load_pct_observed: 'maxLoadPctObserved',
  functional_pass: 'functionalPass',
  sample_counts: 'sampleCounts',
  pre_lock_probe: 'preLock',
  pre_window: 'preWindow',
  post_window: 'postWindow',
  in_lock_post_drift_ratio: 'inLockPostDriftRatio',
  outer_post_drift_ratio: 'outerPostDriftRatio',
  post_drift_ratio: 'postDriftRatio',
  fatal_error: 'fatalError',
  pre_lock_probe_required: 'preLockProbeRequired',
});

const PROBES_SNAKE_ALIASES = Object.freeze({
  pre_window: 'preWindow',
  post_window: 'postWindow',
  pre_lock: 'preLock',
});

const PROBE_SNAKE_ALIASES = Object.freeze({
  max_deviation_pct: 'maxDeviationPct',
  ratio_values: 'ratioValues',
});

const DISCLOSURE_SNAKE_ALIASES = Object.freeze({
  tier_counts: 'tierCounts',
  dpr_readback: 'dprReadback',
  gl_counting: 'glCounting',
  golden_kind: 'goldenKind',
  golden_provenance: 'goldenProvenance',
  boot_prewarm: 'bootPrewarm',
});

const TIER_COUNTS_SNAKE_ALIASES = Object.freeze({
  slot_patch: 'slotPatch',
  component_local: 'componentLocal',
  dom_fallback: 'domFallback',
  pinned_l3: 'pinnedL3',
});

const DPR_READBACK_ENTRY_SNAKE_ALIASES = Object.freeze({
  device_pixel_ratio: 'devicePixelRatio',
  render_scale: 'renderScale',
});

const DISCLOSURE_GOLDEN_SNAKE_ALIASES = Object.freeze({
  golden_kind: 'goldenKind',
  golden_provenance: 'goldenProvenance',
  golden_source: 'goldenSource',
  golden_corpus_hash: 'goldenCorpusHash',
});

const GL_COUNTING_SNAKE_ALIASES = Object.freeze({
  three_excluded: 'threeExcluded',
});

const EVIDENCE_LAYERS_SNAKE_ALIASES = Object.freeze({
  estimated_or_inference: 'estimatedOrInference',
});

const ENVIRONMENT_GPU_SNAKE_ALIASES = Object.freeze({
  unmasked_renderer: 'unmaskedRenderer',
  unmasked_vendor: 'unmaskedVendor',
});

const COLD_MOUNT_SNAKE_ALIASES = Object.freeze({
  frame_ms: 'frameMs',
  row_t: 'rowT',
  wall_to_settled: 'wallToSettled',
  sync_ms: 'syncMs',
});

const HUD_L1_SNAKE_ALIASES = Object.freeze({
  kernel_step: 'kernelStep',
  measure_text: 'measureText',
  slot_js_ms: 'slotJsMs',
});

const GL_DRAW_SNAKE_ALIASES = Object.freeze({
  battle_no_backdrop: 'battleNoBackdrop',
  battle_two_backdrops: 'battleTwoBackdrops',
  scroll_prebaked_backdrop: 'scrollPrebakedBackdrop',
  scroll_live_backdrop: 'scrollLiveBackdrop',
});

const SCROLL_SNAKE_ALIASES = Object.freeze({
  live_backdrop: 'liveBackdrop',
  prebaked_backdrop: 'prebakedBackdrop',
  gpu_ms: 'gpuMs',
  frame_interval_p95: 'frameIntervalP95',
});

const SCROLL_SEGMENT_SNAKE_ALIASES = Object.freeze({
  draw_ms_mean: 'drawMsMean',
});

const BOX_MEASUREMENT_SNAKE_ALIASES = Object.freeze({
  max_box_delta: 'maxBoxDelta',
  rect_diff_count: 'rectDiffCount',
  only_reference: 'onlyReference',
  only_adapted: 'onlyAdapted',
});

const VS_CHROME_MEASUREMENT_SNAKE_ALIASES = Object.freeze({
  ink_mass: 'inkMass',
  ink_applicable: 'inkApplicable',
  ink_mass_applicable: 'inkMassApplicable',
});

const IR_VS_OLD_MEASUREMENT_SNAKE_ALIASES = Object.freeze({
  delta_gt4: 'deltaGt4',
  max_delta: 'maxDelta',
});

const RAW_BOX_ARM_SNAKE_ALIASES = Object.freeze({
  per_dpr: 'perDpr',
  ...BOX_MEASUREMENT_SNAKE_ALIASES,
  text_mismatches: 'textMismatches',
});

const RAW_VSCHROME_ARM_SNAKE_ALIASES = Object.freeze({
  golden_provenance: 'goldenProvenance',
  golden_kind: 'goldenKind',
  golden_environment: 'goldenEnvironment',
  golden_source: 'goldenSource',
  golden_corpus_hash: 'goldenCorpusHash',
  per_dpr: 'perDpr',
  ...VS_CHROME_MEASUREMENT_SNAKE_ALIASES,
  text_rects_count: 'textRectsCount',
  evaluated_ink_mass_bands: 'evaluatedInkMassBands',
  text_mismatches: 'textMismatches',
});

const RAW_IR_VS_OLD_ARM_SNAKE_ALIASES = Object.freeze({
  per_dpr: 'perDpr',
  ...IR_VS_OLD_MEASUREMENT_SNAKE_ALIASES,
});

const VISUAL_EVIDENCE_SNAKE_ALIASES = Object.freeze({
  schema_version: 'schemaVersion',
  golden_kind: 'goldenKind',
  errors_list: 'errors',
});

const MEASUREMENT_LEAF_SPECS = Object.freeze({
  box: Object.freeze({
    keys: Object.freeze(['maxBoxDelta', 'rectDiffCount', 'onlyReference', 'onlyAdapted']),
    numeric: Object.freeze([
      Object.freeze(['maxBoxDelta', false]),
      Object.freeze(['rectDiffCount', true]),
      Object.freeze(['onlyReference', true]),
      Object.freeze(['onlyAdapted', true]),
    ]),
    aliases: BOX_MEASUREMENT_SNAKE_ALIASES,
  }),
  vsChrome: Object.freeze({
    keys: Object.freeze(['paint', 'blob', 'inkMass', 'ink']),
    numeric: Object.freeze([
      Object.freeze(['paint', false]),
      Object.freeze(['blob', true]),
      Object.freeze(['inkMass', false]),
      Object.freeze(['ink', false]),
    ]),
    aliases: VS_CHROME_MEASUREMENT_SNAKE_ALIASES,
  }),
  irVsOld: Object.freeze({
    keys: Object.freeze(['deltaGt4', 'maxDelta']),
    numeric: Object.freeze([
      Object.freeze(['deltaGt4', true]),
      Object.freeze(['maxDelta', false]),
    ]),
    aliases: IR_VS_OLD_MEASUREMENT_SNAKE_ALIASES,
  }),
});

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function isStrictPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function describe(value) {
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function joinPath(base, key) {
  if (!base) return key;
  return `${base}.${key}`;
}

function addError(errors, code, path, message) {
  errors.push({
    source: 'bundle-assembly',
    code,
    path: path === undefined || path === '' ? '$' : path,
    message,
  });
}

function readOwn(obj, key) {
  if (!isStrictPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
  return { present: true, value: obj[key] };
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

// Strict JSON clone: rejects non-finite numbers, undefined/functions/symbols/bigint,
// cycles, dangerous keys, accessors that throw, sparse arrays and every object whose
// prototype is not Object.prototype (class instances, Date, and Object.create(null) are
// all rejected). Each value is read exactly once so throwing getters cannot escape.
function cloneStrictJson(value, path, errors, seen = new Set(), depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      addError(errors, 'invalid-number', path, `${path || '$'} 必须为有限数值（收到 ${describe(value)}）`);
      return undefined;
    }
    return value;
  }
  if (type !== 'object') {
    addError(errors, 'invalid-type', path, `${path || '$'} 必须为 JSON 值（收到 ${type}）`);
    return undefined;
  }
  if (depth > MAX_CLONE_DEPTH) {
    addError(errors, 'too-deep', path, `${path || '$'} 超过最大嵌套深度 ${MAX_CLONE_DEPTH}`);
    return undefined;
  }
  if (seen.has(value)) {
    addError(errors, 'cyclic-input', path, `${path || '$'} 存在循环引用（拒绝非 JSON 输入）`);
    return undefined;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        addError(errors, 'unreadable-field', path, `${path || '$'} 无法枚举数组键`);
        return undefined;
      }
      const len = value.length;
      if (!Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
        addError(errors, 'invalid-type', path, `${path || '$'} 数组长度非法`);
        return undefined;
      }
      for (const key of keys) {
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= len) {
          addError(errors, 'unexpected-field', joinPath(path, key), `${joinPath(path, key)} 不是合法数组下标（拒绝额外属性）`);
        }
      }
      const out = [];
      for (let i = 0; i < len; i += 1) {
        const itemPath = `${path || ''}[${i}]`;
        if (!hasOwn(value, i)) {
          addError(errors, 'invalid-type', itemPath, `${itemPath} 不能为稀疏数组空洞`);
          out.push(null);
          continue;
        }
        let item;
        try {
          item = value[i];
        } catch {
          addError(errors, 'unreadable-field', itemPath, `${itemPath} 无法读取（getter 抛错）`);
          out.push(null);
          continue;
        }
        const cloned = cloneStrictJson(item, itemPath, errors, seen, depth + 1);
        out.push(cloned === undefined ? null : cloned);
      }
      return out;
    }
    if (!isStrictPlainObject(value)) {
      let protoName = 'unknown';
      try {
        const proto = Object.getPrototypeOf(value);
        protoName = proto === null ? 'null' : (proto && proto.constructor && proto.constructor.name) || 'custom';
      } catch {
        protoName = 'unreadable';
      }
      addError(errors, 'non-plain-object', path, `${path || '$'} 必须为普通对象（收到原型 ${protoName}；拒绝原型继承、Object.create(null) 与类实例）`);
      return undefined;
    }
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      addError(errors, 'unreadable-field', path, `${path || '$'} 无法枚举键`);
      return undefined;
    }
    let symbols = [];
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch {
      symbols = [];
    }
    if (symbols.length > 0) {
      addError(errors, 'unexpected-symbol-key', path, `${path || '$'} 含 symbol 键（拒绝非 JSON 输入）`);
    }
    const out = {};
    for (const key of keys) {
      const childPath = joinPath(path, key);
      if (DANGEROUS_KEYS.has(key)) {
        addError(errors, 'forbidden-key', childPath, `${childPath} 为不安全键名，拒绝输入`);
        continue;
      }
      let child;
      try {
        child = value[key];
      } catch {
        addError(errors, 'unreadable-field', childPath, `${childPath} 无法读取（getter 抛错）`);
        continue;
      }
      if (child === undefined) {
        addError(errors, 'invalid-type', childPath, `${childPath} 不能为 undefined（非 JSON 值）`);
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

function rejectSnakeAliases(obj, path, aliasMap, errors) {
  if (!isStrictPlainObject(obj)) return;
  for (const alias of Object.keys(aliasMap)) {
    if (!hasOwn(obj, alias)) continue;
    const canonical = aliasMap[alias];
    addError(
      errors,
      'snake-case-alias',
      joinPath(path, alias),
      `${joinPath(path, alias)} 使用了 snake_case 别名 ${alias}；只接受 canonical camelCase 字段 ${canonical}`,
    );
  }
}

function checkForbiddenExemptionKeysTopLevel(obj, path, errors) {
  if (!isStrictPlainObject(obj)) return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      const p = joinPath(path, key);
      addError(errors, 'forbidden-exemption-field', p, `输入禁止携带正式 M1 豁免声明字段 ${p}`);
    }
  }
}

function checkNumberField(obj, key, path, { integer = false, positive = false } = {}, errors) {
  const field = readOwn(obj, key);
  if (!field.present) {
    addError(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    return null;
  }
  const value = field.value;
  if (typeof value !== 'number') {
    addError(errors, 'invalid-type', path, `${path} 必须为数值（收到 ${describe(value)}）`);
    return null;
  }
  if (!Number.isFinite(value)) {
    addError(errors, 'invalid-number', path, `${path} 必须为有限数值（收到 ${describe(value)}）`);
    return null;
  }
  if (positive ? !(value > 0) : !(value >= 0)) {
    addError(errors, 'invalid-value', path, `${path} 必须${positive ? ' > 0' : ' >= 0'}（收到 ${value}）`);
    return null;
  }
  if (integer && !Number.isInteger(value)) {
    addError(errors, 'invalid-value', path, `${path} 必须为整数（收到 ${value}）`);
    return null;
  }
  return value;
}

function checkNonEmptyStringField(obj, key, path, errors) {
  const field = readOwn(obj, key);
  if (!field.present) {
    addError(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    return null;
  }
  if (typeof field.value !== 'string' || field.value.length === 0) {
    addError(errors, 'invalid-type', path, `${path} 必须为非空字符串（收到 ${describe(field.value)}）`);
    return null;
  }
  return field.value;
}

function optionalNonEmptyStringField(obj, key, path, errors) {
  const field = readOwn(obj, key);
  if (!field.present) return null;
  if (typeof field.value !== 'string' || field.value.length === 0) {
    addError(errors, 'invalid-type', path, `${path} 若提供必须为非空字符串（收到 ${describe(field.value)}）`);
    return null;
  }
  return field.value;
}

function validateSamplesArray(value, path, errors) {
  if (!Array.isArray(value)) {
    addError(errors, 'invalid-type', path, `${path} 必须为非负有限数值数组（收到 ${describe(value)}）`);
    return;
  }
  if (value.length === 0) {
    addError(errors, 'invalid-value', path, `${path} 不能为空数组`);
    return;
  }
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'number' || !Number.isFinite(item) || item < 0) {
      addError(errors, 'invalid-type', `${path}[${i}]`, `${path}[${i}] 必须为非负有限数值（收到 ${describe(item)}）`);
      return;
    }
  }
}

function gpuFingerprintText(gpu) {
  if (!isStrictPlainObject(gpu)) return '';
  const parts = [];
  for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
    const value = gpu[key];
    if (typeof value === 'string' && value.length > 0) parts.push(value);
  }
  return parts.join(' ');
}

function readEnvIdentity(env) {
  const chromeVersion = isStrictPlainObject(env.chrome)
    && typeof env.chrome.version === 'string' && env.chrome.version.length > 0
    ? env.chrome.version
    : null;
  const gpuText = isStrictPlainObject(env.gpu) ? gpuFingerprintText(env.gpu) : '';
  let viewport = null;
  if (isStrictPlainObject(env.viewport)) {
    const w = env.viewport.width;
    const h = env.viewport.height;
    if (typeof w === 'number' && Number.isFinite(w) && w > 0
      && typeof h === 'number' && Number.isFinite(h) && h > 0) {
      viewport = { width: w, height: h };
    }
  }
  let osPlatform = null;
  let osPath = null;
  if (isStrictPlainObject(env.os) && typeof env.os.platform === 'string' && env.os.platform.length > 0) {
    osPlatform = env.os.platform;
    osPath = 'os.platform';
  } else if (typeof env.platform === 'string' && env.platform.length > 0) {
    osPlatform = env.platform;
    osPath = 'platform';
  }
  let dprs = null;
  if (Array.isArray(env.dprs)) {
    const items = env.dprs;
    if (items.every((item) => typeof item === 'number' && Number.isFinite(item))) {
      dprs = items.map((item) => (item === 0 ? 0 : item)).sort((a, b) => a - b);
    }
  }
  return { chromeVersion, gpuText, viewport, osPlatform, osPath, dprs };
}

function sameNumberList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function compareEnvIdentity(identity, basePath, manifestIdentity, errors) {
  if (!identity || !manifestIdentity) return;
  if (identity.chromeVersion !== null && manifestIdentity.chromeVersion !== null
    && identity.chromeVersion !== manifestIdentity.chromeVersion) {
    addError(
      errors,
      'env-fingerprint-mismatch',
      `${basePath}.chrome.version`,
      `${basePath}.chrome.version=${JSON.stringify(identity.chromeVersion)} 与正式 manifest 的 ${JSON.stringify(manifestIdentity.chromeVersion)} 不一致，拒绝跨环境混用`,
    );
  }
  if (identity.gpuText !== '' && manifestIdentity.gpuText !== ''
    && identity.gpuText !== manifestIdentity.gpuText) {
    addError(
      errors,
      'env-fingerprint-mismatch',
      `${basePath}.gpu`,
      `${basePath}.gpu 指纹与正式 manifest 不一致（收到 ${JSON.stringify(identity.gpuText)}；基线 ${JSON.stringify(manifestIdentity.gpuText)}），拒绝跨环境混用`,
    );
  }
  if (identity.osPlatform !== null && manifestIdentity.osPlatform !== null
    && identity.osPlatform !== manifestIdentity.osPlatform) {
    const osSub = identity.osPath || 'platform';
    addError(
      errors,
      'env-fingerprint-mismatch',
      `${basePath}.${osSub}`,
      `${basePath}.${osSub}=${JSON.stringify(identity.osPlatform)} 与正式 manifest 的 ${JSON.stringify(manifestIdentity.osPlatform)} 不一致，拒绝跨环境混用`,
    );
  }
  if (identity.viewport !== null && manifestIdentity.viewport !== null) {
    if (identity.viewport.width !== manifestIdentity.viewport.width) {
      addError(
        errors,
        'env-fingerprint-mismatch',
        `${basePath}.viewport.width`,
        `${basePath}.viewport.width=${identity.viewport.width} 与正式 manifest 的 ${manifestIdentity.viewport.width} 不一致`,
      );
    }
    if (identity.viewport.height !== manifestIdentity.viewport.height) {
      addError(
        errors,
        'env-fingerprint-mismatch',
        `${basePath}.viewport.height`,
        `${basePath}.viewport.height=${identity.viewport.height} 与正式 manifest 的 ${manifestIdentity.viewport.height} 不一致`,
      );
    }
  }
  if (identity.dprs !== null && manifestIdentity.dprs !== null && !sameNumberList(identity.dprs, manifestIdentity.dprs)) {
    addError(
      errors,
      'env-fingerprint-mismatch',
      `${basePath}.dprs`,
      `${basePath}.dprs=${JSON.stringify(identity.dprs)} 与正式 manifest 的 ${JSON.stringify(manifestIdentity.dprs)} 不一致`,
    );
  }
}

function validateManifestInput(manifest, errors) {
  if (!isStrictPlainObject(manifest)) {
    addError(errors, 'invalid-type', 'manifest', `manifest 必须为正式环境清单对象（收到 ${describe(manifest)}）`);
    return null;
  }
  const check = validateM1FormalEnvManifest(manifest);
  for (const e of check.errors) {
    const p = e.path === '$' ? 'manifest' : `manifest.${e.path}`;
    addError(errors, e.code, p, e.message);
  }
  const viewportField = readOwn(manifest, 'viewport');
  if (!viewportField.present) {
    addError(errors, 'missing-field', 'manifest.viewport', '缺少必需字段 manifest.viewport（正式环境清单必须锁定视口）');
  } else if (!isStrictPlainObject(viewportField.value)) {
    addError(errors, 'invalid-type', 'manifest.viewport', 'manifest.viewport 必须为对象');
  } else {
    checkNumberField(viewportField.value, 'width', 'manifest.viewport.width', { positive: true }, errors);
    checkNumberField(viewportField.value, 'height', 'manifest.viewport.height', { positive: true }, errors);
  }
  const chromeVersion = isStrictPlainObject(manifest.chrome)
    && typeof manifest.chrome.version === 'string' && manifest.chrome.version.length > 0
    ? manifest.chrome.version
    : null;
  const viewport = readEnvIdentity(manifest).viewport;
  const dprs = Array.isArray(manifest.dprs)
    && manifest.dprs.every((item) => typeof item === 'number' && Number.isFinite(item))
    ? manifest.dprs.map((item) => (item === 0 ? 0 : item)).sort((a, b) => a - b)
    : null;
  return {
    osPlatform: typeof check.derived.osPlatform === 'string' ? check.derived.osPlatform : null,
    chromeVersion,
    chromeMajor: check.derived.chromeMajor,
    gpuText: check.derived.gpuText,
    viewport,
    dprs,
  };
}

function validateEnvironmentInput(environment, errors) {
  if (!isStrictPlainObject(environment)) {
    addError(errors, 'invalid-type', 'environment', `environment 必须为对象（收到 ${describe(environment)}）`);
    return null;
  }
  checkForbiddenExemptionKeysTopLevel(environment, 'environment', errors);
  const chromeField = readOwn(environment, 'chrome');
  if (!chromeField.present) {
    addError(errors, 'missing-field', 'environment.chrome', '缺少必需字段 environment.chrome');
  } else if (!isStrictPlainObject(chromeField.value)) {
    addError(errors, 'invalid-type', 'environment.chrome', 'environment.chrome 必须为对象');
  } else {
    checkNonEmptyStringField(chromeField.value, 'version', 'environment.chrome.version', errors);
  }
  const gpuField = readOwn(environment, 'gpu');
  if (!gpuField.present) {
    addError(errors, 'missing-field', 'environment.gpu', '缺少必需字段 environment.gpu');
  } else if (!isStrictPlainObject(gpuField.value)) {
    addError(errors, 'invalid-type', 'environment.gpu', 'environment.gpu 必须为对象');
  } else {
    rejectSnakeAliases(gpuField.value, 'environment.gpu', ENVIRONMENT_GPU_SNAKE_ALIASES, errors);
    const unmasked = ownString(gpuField.value, 'unmaskedRenderer');
    const renderer = ownString(gpuField.value, 'renderer');
    if (!unmasked && !renderer) {
      addError(errors, 'missing-field', 'environment.gpu', 'environment.gpu 至少需要非空 unmaskedRenderer 或 renderer');
    }
  }
  const viewportField = readOwn(environment, 'viewport');
  if (!viewportField.present) {
    addError(errors, 'missing-field', 'environment.viewport', '缺少必需字段 environment.viewport');
  } else if (!isStrictPlainObject(viewportField.value)) {
    addError(errors, 'invalid-type', 'environment.viewport', 'environment.viewport 必须为对象');
  } else {
    checkNumberField(viewportField.value, 'width', 'environment.viewport.width', { positive: true }, errors);
    checkNumberField(viewportField.value, 'height', 'environment.viewport.height', { positive: true }, errors);
  }
  const dprsField = readOwn(environment, 'dprs');
  if (!dprsField.present) {
    addError(errors, 'missing-field', 'environment.dprs', '缺少必需字段 environment.dprs');
  } else if (!Array.isArray(dprsField.value)) {
    addError(errors, 'invalid-type', 'environment.dprs', 'environment.dprs 必须为数值数组');
  } else {
    const items = dprsField.value;
    for (let i = 0; i < items.length; i += 1) {
      if (typeof items[i] !== 'number' || !Number.isFinite(items[i])) {
        addError(errors, 'invalid-type', `environment.dprs[${i}]`, `environment.dprs[${i}] 必须为有限数值`);
      }
    }
    if (!items.includes(1) || !items.includes(2)) {
      addError(errors, 'invalid-value', 'environment.dprs', 'environment.dprs 必须同时包含 DPR=1 与 DPR=2（双测硬要求）');
    }
  }
  return readEnvIdentity(environment);
}

function ownString(obj, key) {
  if (!isStrictPlainObject(obj) || !hasOwn(obj, key)) return null;
  const value = obj[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function validateEvidenceLayersInput(layers, errors) {
  if (!isStrictPlainObject(layers)) {
    addError(errors, 'invalid-type', 'evidenceLayers', `evidenceLayers 必须为对象（收到 ${describe(layers)}）`);
    return;
  }
  rejectSnakeAliases(layers, 'evidenceLayers', EVIDENCE_LAYERS_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(layers, 'evidenceLayers', errors);
  for (const key of ['measured', 'estimatedOrInference', 'unverified']) {
    const path = `evidenceLayers.${key}`;
    const field = readOwn(layers, key);
    if (!field.present) {
      addError(errors, 'missing-field', path, `缺少必需字段 ${path}`);
      continue;
    }
    if (!Array.isArray(field.value)) {
      addError(errors, 'invalid-type', path, `${path} 必须为字符串数组`);
      continue;
    }
    if (key === 'measured' && field.value.length === 0) {
      addError(errors, 'invalid-value', path, `${path} 不能为空数组（正式报告至少需一条实测/代码实证说明）`);
    }
    for (let i = 0; i < field.value.length; i += 1) {
      if (typeof field.value[i] !== 'string' || field.value[i].length === 0) {
        addError(errors, 'invalid-type', `${path}[${i}]`, `${path}[${i}] 必须为非空字符串`);
        break;
      }
    }
  }
}

function validateMetricLeaf(obj, path, spec, errors) {
  if (!isStrictPlainObject(obj)) {
    addError(errors, 'invalid-type', path, `${path} 必须为对象（收到 ${describe(obj)}）`);
    return null;
  }
  rejectSnakeAliases(obj, path, spec.aliases, errors);
  checkForbiddenExemptionKeysTopLevel(obj, path, errors);
  for (const key of Object.keys(obj)) {
    if (spec.keys.includes(key)) continue;
    if (hasOwn(spec.aliases, key)) continue;
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) continue;
    addError(errors, 'unexpected-field', joinPath(path, key), `${joinPath(path, key)} 不是 ${path} 的规范指标字段`);
  }
  const out = {};
  for (const [key, integer] of spec.numeric) {
    const value = checkNumberField(obj, key, joinPath(path, key), { integer }, errors);
    out[key] = value;
  }
  return out;
}

function extractVisualMetrics(measurements, basePath, errors, { requireGoldenKind }) {
  const path = basePath || '';
  if (!isStrictPlainObject(measurements)) {
    addError(errors, 'invalid-type', path || 'measurements', `${path || 'measurements'} 必须为 adapter measurements 对象`);
    return null;
  }
  const boxField = readOwn(measurements, 'box');
  const vsField = readOwn(measurements, 'vsChrome');
  const irField = readOwn(measurements, 'irVsOld');
  let box = null;
  let vsChrome = null;
  let irVsOld = null;
  if (!boxField.present) addError(errors, 'missing-field', joinPath(path, 'box'), `缺少必需字段 ${joinPath(path, 'box')}`);
  else box = validateMetricLeaf(boxField.value, joinPath(path, 'box'), MEASUREMENT_LEAF_SPECS.box, errors);
  if (!vsField.present) addError(errors, 'missing-field', joinPath(path, 'vsChrome'), `缺少必需字段 ${joinPath(path, 'vsChrome')}`);
  else vsChrome = validateMetricLeaf(vsField.value, joinPath(path, 'vsChrome'), MEASUREMENT_LEAF_SPECS.vsChrome, errors);
  if (!irField.present) addError(errors, 'missing-field', joinPath(path, 'irVsOld'), `缺少必需字段 ${joinPath(path, 'irVsOld')}`);
  else irVsOld = validateMetricLeaf(irField.value, joinPath(path, 'irVsOld'), MEASUREMENT_LEAF_SPECS.irVsOld, errors);

  const disclosurePath = joinPath(path, 'disclosure');
  const disclosure = measurements.disclosure;
  let golden = null;
  let dprReadback = null;
  if (!isStrictPlainObject(disclosure)) {
    addError(errors, 'missing-field', disclosurePath, `缺少必需字段 ${disclosurePath}（adapter 输出含 golden 与 dprReadback）`);
  } else {
    const goldenPath = `${disclosurePath}.golden`;
    const goldenRaw = disclosure.golden;
    if (!isStrictPlainObject(goldenRaw)) {
      addError(errors, 'missing-field', goldenPath, `缺少必需字段 ${goldenPath}`);
    } else {
      let provenance = null;
      const provField = readOwn(goldenRaw, 'provenance');
      if (!provField.present) {
        addError(errors, 'golden-provenance-invalid', `${goldenPath}.provenance`, `缺少 ${goldenPath}.provenance（必须等于 "official-chrome"）`);
      } else if (provField.value !== M1_GOLDEN_PROVENANCE_OFFICIAL) {
        addError(errors, 'golden-provenance-invalid', `${goldenPath}.provenance`, `golden 只能溯源原版 Chrome：provenance 必须等于 ${JSON.stringify(M1_GOLDEN_PROVENANCE_OFFICIAL)}（收到 ${describe(provField.value)}）`);
      } else {
        provenance = provField.value;
      }
      let goldenKind = null;
      const kindField = readOwn(goldenRaw, 'goldenKind');
      if (requireGoldenKind) {
        if (!kindField.present) {
          addError(errors, 'golden-kind-missing', `${goldenPath}.goldenKind`, `缺少显式 goldenKind（正式装配要求 goldenKind === ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}，dom-mirror 等合成参考证据拒绝）`);
        } else if (kindField.value !== M1_GOLDEN_KIND_OFFICIAL) {
          addError(errors, 'golden-kind-invalid', `${goldenPath}.goldenKind`, `goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}（拒绝 dom-mirror 等合成参考证据，收到 ${describe(kindField.value)}）`);
        } else {
          goldenKind = kindField.value;
        }
      } else if (kindField.present) {
        if (kindField.value !== M1_GOLDEN_KIND_OFFICIAL) {
          addError(errors, 'golden-kind-invalid', `${goldenPath}.goldenKind`, `goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}（收到 ${describe(kindField.value)}）`);
        } else {
          goldenKind = kindField.value;
        }
      }
      const goldenSource = optionalNonEmptyStringField(goldenRaw, 'goldenSource', `${goldenPath}.goldenSource`, errors);
      const goldenCorpusHash = optionalNonEmptyStringField(goldenRaw, 'goldenCorpusHash', `${goldenPath}.goldenCorpusHash`, errors);
      golden = { provenance, goldenKind, goldenSource, goldenCorpusHash };
    }

    const rbPath = `${disclosurePath}.dprReadback`;
    const rbRaw = disclosure.dprReadback;
    if (!isStrictPlainObject(rbRaw)) {
      addError(errors, 'missing-field', rbPath, `缺少必需字段 ${rbPath}`);
    } else {
      dprReadback = {};
      for (const dpr of ['1', '2']) {
        const entryPath = `${rbPath}.${dpr}`;
        const entry = rbRaw[dpr];
        if (!isStrictPlainObject(entry)) {
          addError(errors, 'missing-field', entryPath, `缺少必需字段 ${entryPath}`);
          continue;
        }
        const dprValue = checkNumberField(entry, 'devicePixelRatio', `${entryPath}.devicePixelRatio`, {}, errors);
        if (dprValue !== null && dprValue !== Number(dpr)) {
          addError(errors, 'invalid-value', `${entryPath}.devicePixelRatio`, `${entryPath}.devicePixelRatio 必须等于 ${dpr}（收到 ${dprValue}）`);
        }
        const scale = checkNumberField(entry, 'renderScale', `${entryPath}.renderScale`, { positive: true }, errors);
        dprReadback[dpr] = { devicePixelRatio: dprValue, renderScale: scale };
      }
    }
  }
  return {
    box,
    vsChrome,
    irVsOld,
    golden,
    dprReadback,
  };
}

function checkArmAliases(arm, armPath, aliasMap, perDprEntryMap, errors) {
  if (!isStrictPlainObject(arm)) return;
  rejectSnakeAliases(arm, armPath, aliasMap, errors);
  checkForbiddenExemptionKeysTopLevel(arm, armPath, errors);
  if (!perDprEntryMap) return;
  const perDprField = readOwn(arm, 'perDpr');
  if (!perDprField.present || !isStrictPlainObject(perDprField.value)) return;
  for (const dpr of Object.keys(perDprField.value)) {
    const entry = perDprField.value[dpr];
    if (isStrictPlainObject(entry)) {
      rejectSnakeAliases(entry, `${armPath}.perDpr.${dpr}`, perDprEntryMap, errors);
    }
  }
}

function checkRawArmEnv(arm, armPath, envKey, manifestIdentity, errors) {
  if (!isStrictPlainObject(arm)) return;
  const envPath = `${armPath}.${envKey}`;
  const envField = readOwn(arm, envKey);
  if (!envField.present) {
    addError(errors, 'missing-evidence', envPath, `${envPath} 缺少 environment 声明，必须与正式 manifest 同环境（拒绝未声明环境的证据臂）`);
    return;
  }
  if (!isStrictPlainObject(envField.value)) {
    addError(errors, 'invalid-type', envPath, `${envPath} 必须为环境清单对象`);
    return;
  }
  const identity = readEnvIdentity(envField.value);
  if (identity.chromeVersion === null) {
    addError(errors, 'missing-field', `${envPath}.chrome.version`, `缺少 ${envPath}.chrome.version`);
  }
  if (identity.gpuText === '') {
    addError(errors, 'missing-field', `${envPath}.gpu`, `缺少 ${envPath}.gpu 指纹`);
  }
  if (identity.osPlatform === null) {
    addError(errors, 'missing-field', `${envPath}.os.platform`, `缺少 ${envPath}.os.platform`);
  }
  compareEnvIdentity(identity, envPath, manifestIdentity, errors);
}

function validateRawVisualArms(cloned, manifestIdentity, errors) {
  const boxArm = cloned.box;
  const vsArm = cloned.vsChrome;
  const irArm = cloned.irVsOld;
  checkArmAliases(boxArm, 'box', RAW_BOX_ARM_SNAKE_ALIASES, { ...BOX_MEASUREMENT_SNAKE_ALIASES, text_mismatches: 'textMismatches' }, errors);
  checkArmAliases(
    vsArm,
    'vsChrome',
    RAW_VSCHROME_ARM_SNAKE_ALIASES,
    {
      ...VS_CHROME_MEASUREMENT_SNAKE_ALIASES,
      text_rects_count: 'textRectsCount',
      evaluated_ink_mass_bands: 'evaluatedInkMassBands',
      text_mismatches: 'textMismatches',
    },
    errors,
  );
  checkArmAliases(irArm, 'irVsOld', RAW_IR_VS_OLD_ARM_SNAKE_ALIASES, IR_VS_OLD_MEASUREMENT_SNAKE_ALIASES, errors);
  checkRawArmEnv(boxArm, 'box', 'environment', manifestIdentity, errors);
  checkRawArmEnv(vsArm, 'vsChrome', 'goldenEnvironment', manifestIdentity, errors);
  checkRawArmEnv(irArm, 'irVsOld', 'environment', manifestIdentity, errors);

  const result = { goldenKind: null, goldenSource: null, goldenCorpusHash: null };
  if (!isStrictPlainObject(vsArm)) return result;
  const kindField = readOwn(vsArm, 'goldenKind');
  if (!kindField.present) {
    addError(errors, 'golden-kind-missing', 'vsChrome.goldenKind', `缺少显式 goldenKind（正式装配要求 vsChrome.goldenKind === ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}；dom-mirror 等合成参考证据拒绝）`);
  } else if (typeof kindField.value !== 'string') {
    addError(errors, 'invalid-type', 'vsChrome.goldenKind', `vsChrome.goldenKind 必须为字符串（收到 ${describe(kindField.value)}）`);
  } else if (kindField.value !== M1_GOLDEN_KIND_OFFICIAL) {
    addError(errors, 'golden-kind-invalid', 'vsChrome.goldenKind', `vsChrome.goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}（拒绝 dom-mirror 等合成参考证据，收到 ${describe(kindField.value)}）`);
  } else {
    result.goldenKind = kindField.value;
  }
  result.goldenSource = optionalNonEmptyStringField(vsArm, 'goldenSource', 'vsChrome.goldenSource', errors);
  result.goldenCorpusHash = optionalNonEmptyStringField(vsArm, 'goldenCorpusHash', 'vsChrome.goldenCorpusHash', errors);
  return result;
}

function pushAdapterErrors(errors, adapterErrors) {
  if (!Array.isArray(adapterErrors)) return;
  for (const e of adapterErrors) {
    const path = e && typeof e.path === 'string' && e.path.length > 0 ? e.path : 'visualEvidence';
    const code = e && typeof e.code === 'string' && e.code.length > 0 ? e.code : 'adapter-error';
    const message = e && typeof e.message === 'string' ? e.message : 'visual evidence adapter rejected input';
    errors.push({ source: 'visual-evidence-adapter', code, path, message });
  }
}

function combineGoldenField(a, b, path, label, errors) {
  if (a !== null && b !== null && a !== b) {
    addError(errors, 'golden-identity-conflict', path, `${path} 在 ${label} 间不一致（${JSON.stringify(a)} vs ${JSON.stringify(b)}），拒绝矛盾 golden 溯源`);
  }
  return a !== null ? a : b;
}

function validateVisualEvidenceResult(ve, manifestIdentity, errors) {
  if (!isStrictPlainObject(ve)) {
    addError(errors, 'invalid-type', 'visualEvidence', `visualEvidence 必须为 adapter 结果对象（收到 ${describe(ve)}）`);
    return null;
  }
  rejectSnakeAliases(ve, 'visualEvidence', VISUAL_EVIDENCE_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(ve, 'visualEvidence', errors);
  const svField = readOwn(ve, 'schemaVersion');
  if (!svField.present) {
    addError(errors, 'missing-field', 'visualEvidence.schemaVersion', '缺少 visualEvidence.schemaVersion');
  } else if (svField.value !== M1_ASSEMBLY_VISUAL_EVIDENCE_SCHEMA_VERSION) {
    addError(errors, 'invalid-value', 'visualEvidence.schemaVersion', `visualEvidence.schemaVersion 必须等于 ${JSON.stringify(M1_ASSEMBLY_VISUAL_EVIDENCE_SCHEMA_VERSION)}（收到 ${describe(svField.value)}）`);
  }
  const kindField = readOwn(ve, 'kind');
  if (!kindField.present) {
    addError(errors, 'missing-field', 'visualEvidence.kind', '缺少 visualEvidence.kind');
  } else if (kindField.value !== M1_ASSEMBLY_VISUAL_EVIDENCE_KIND) {
    addError(errors, 'invalid-value', 'visualEvidence.kind', `visualEvidence.kind 必须等于 ${JSON.stringify(M1_ASSEMBLY_VISUAL_EVIDENCE_KIND)}（收到 ${describe(kindField.value)}）`);
  }
  const okField = readOwn(ve, 'ok');
  if (!okField.present) {
    addError(errors, 'missing-field', 'visualEvidence.ok', '缺少 visualEvidence.ok');
  } else if (okField.value !== true) {
    addError(errors, 'visual-evidence-not-ok', 'visualEvidence.ok', `visualEvidence.ok 必须为 true（收到 ${describe(okField.value)}；被拒绝的 adapter 结果不得充当视觉证据）`);
  }
  const errorsField = readOwn(ve, 'errors');
  if (errorsField.present) {
    if (!Array.isArray(errorsField.value)) {
      addError(errors, 'invalid-type', 'visualEvidence.errors', 'visualEvidence.errors 必须为数组');
    } else if (errorsField.value.length > 0) {
      addError(errors, 'visual-evidence-not-ok', 'visualEvidence.errors', `visualEvidence.errors 非空（${errorsField.value.length} 项），与 ok=true 矛盾`);
    }
  }
  const measurementsField = readOwn(ve, 'measurements');
  if (!measurementsField.present) {
    addError(errors, 'missing-field', 'visualEvidence.measurements', '缺少 visualEvidence.measurements');
    return null;
  }
  const visual = extractVisualMetrics(measurementsField.value, 'visualEvidence.measurements', errors, { requireGoldenKind: true });
  if (visual && visual.dprReadback && manifestIdentity && manifestIdentity.viewport) {
    for (const dpr of ['1', '2']) {
      const entry = visual.dprReadback[dpr];
      if (!entry || entry.renderScale === null) continue;
      const expected = computeM1ExpectedRenderScale({
        dpr: Number(dpr),
        width: manifestIdentity.viewport.width,
        height: manifestIdentity.viewport.height,
      });
      if (Math.abs(entry.renderScale - expected) > 1e-6) {
        addError(
          errors,
          'dpr-readback-mismatch',
          `visualEvidence.measurements.disclosure.dprReadback.${dpr}.renderScale`,
          `renderScale=${entry.renderScale} 与正式 manifest viewport 默认公式值 ${expected} 不一致（DPR=${dpr}）`,
        );
      }
    }
  }
  return visual;
}

function validateColdMountSection(section, errors) {
  if (!isStrictPlainObject(section)) {
    addError(errors, 'invalid-type', 'coldMount', `coldMount 必须为对象（收到 ${describe(section)}）`);
    return;
  }
  rejectSnakeAliases(section, 'coldMount', COLD_MOUNT_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(section, 'coldMount', errors);
  const frameField = readOwn(section, 'frameMs');
  if (!frameField.present) {
    addError(errors, 'missing-field', 'coldMount.frameMs', '缺少必需字段 coldMount.frameMs');
  } else if (typeof frameField.value === 'number') {
    checkNumberField(section, 'frameMs', 'coldMount.frameMs', {}, errors);
  } else if (isStrictPlainObject(frameField.value)) {
    const frame = frameField.value;
    checkNumberField(frame, 'max', 'coldMount.frameMs.max', {}, errors);
    const samplesField = readOwn(frame, 'samples');
    if (samplesField.present) validateSamplesArray(samplesField.value, 'coldMount.frameMs.samples', errors);
  } else {
    addError(errors, 'invalid-type', 'coldMount.frameMs', `coldMount.frameMs 必须为峰值数值或含 max 的统计对象（收到 ${describe(frameField.value)}）`);
  }
  checkNumberField(section, 'rowT', 'coldMount.rowT', {}, errors);
  checkNumberField(section, 'wallToSettled', 'coldMount.wallToSettled', {}, errors);
  checkNumberField(section, 'syncMs', 'coldMount.syncMs', {}, errors);
}

function validateHudL1Section(section, errors) {
  if (!isStrictPlainObject(section)) {
    addError(errors, 'invalid-type', 'hudL1', `hudL1 必须为对象（收到 ${describe(section)}）`);
    return;
  }
  rejectSnakeAliases(section, 'hudL1', HUD_L1_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(section, 'hudL1', errors);
  checkNumberField(section, 'kernelStep', 'hudL1.kernelStep', { integer: true }, errors);
  checkNumberField(section, 'measureText', 'hudL1.measureText', { integer: true }, errors);
  const slotField = readOwn(section, 'slotJsMs');
  if (!slotField.present) {
    addError(errors, 'missing-field', 'hudL1.slotJsMs', '缺少必需字段 hudL1.slotJsMs');
  } else if (!isStrictPlainObject(slotField.value)) {
    addError(errors, 'invalid-type', 'hudL1.slotJsMs', `hudL1.slotJsMs 必须为统计对象（median/max/samples，收到 ${describe(slotField.value)}）`);
  } else {
    const slot = slotField.value;
    checkNumberField(slot, 'median', 'hudL1.slotJsMs.median', {}, errors);
    checkNumberField(slot, 'max', 'hudL1.slotJsMs.max', {}, errors);
    const samplesField = readOwn(slot, 'samples');
    if (!samplesField.present) {
      addError(errors, 'missing-field', 'hudL1.slotJsMs.samples', '缺少必需字段 hudL1.slotJsMs.samples');
    } else {
      validateSamplesArray(samplesField.value, 'hudL1.slotJsMs.samples', errors);
    }
  }
}

function validateGlDrawSection(section, errors) {
  if (!isStrictPlainObject(section)) {
    addError(errors, 'invalid-type', 'glDraw', `glDraw 必须为对象（收到 ${describe(section)}）`);
    return;
  }
  rejectSnakeAliases(section, 'glDraw', GL_DRAW_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(section, 'glDraw', errors);
  for (const key of ['battleNoBackdrop', 'battleTwoBackdrops', 'scrollPrebakedBackdrop', 'scrollLiveBackdrop']) {
    const field = readOwn(section, key);
    if (field.present && field.value === null) {
      addError(errors, 'invalid-type', `glDraw.${key}`, `glDraw.${key} 为 null（not-measured 不完整臂）；正式 bundle 必须给出四档实测值，拒绝以默认值/0 填充`);
      continue;
    }
    checkNumberField(section, key, `glDraw.${key}`, {}, errors);
  }
  const countingField = readOwn(section, 'counting');
  if (countingField.present) {
    if (!isStrictPlainObject(countingField.value)) {
      addError(errors, 'invalid-type', 'glDraw.counting', 'glDraw.counting 若提供必须为对象');
    } else {
      rejectSnakeAliases(countingField.value, 'glDraw.counting', GL_COUNTING_SNAKE_ALIASES, errors);
      const threeField = readOwn(countingField.value, 'threeExcluded');
      if (threeField.present) {
        if (typeof threeField.value !== 'boolean') {
          addError(errors, 'invalid-type', 'glDraw.counting.threeExcluded', 'glDraw.counting.threeExcluded 必须为布尔值');
        } else if (threeField.value !== true) {
          addError(errors, 'gl-three-not-excluded', 'glDraw.counting.threeExcluded', 'GL 计数必须显式剔除 Three（glDraw.counting.threeExcluded=true）');
        }
      }
    }
  }
}

function validateScrollSection(section, errors) {
  if (!isStrictPlainObject(section)) {
    addError(errors, 'invalid-type', 'scroll', `scroll 必须为对象（收到 ${describe(section)}）`);
    return;
  }
  rejectSnakeAliases(section, 'scroll', SCROLL_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(section, 'scroll', errors);
  for (const key of ['liveBackdrop', 'prebakedBackdrop']) {
    const path = `scroll.${key}`;
    const field = readOwn(section, key);
    if (!field.present) {
      addError(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    } else if (!isStrictPlainObject(field.value)) {
      addError(errors, 'invalid-type', path, `${path} 必须为对象（收到 ${describe(field.value)}）`);
    } else {
      rejectSnakeAliases(field.value, path, SCROLL_SEGMENT_SNAKE_ALIASES, errors);
      checkForbiddenExemptionKeysTopLevel(field.value, path, errors);
      const meanField = readOwn(field.value, 'drawMsMean');
      if (meanField.present && meanField.value === null) {
        addError(errors, 'invalid-type', `${path}.drawMsMean`, `${path}.drawMsMean 为 null（not-measured 不完整臂）；正式 bundle 必须给出实测值`);
        continue;
      }
      checkNumberField(field.value, 'drawMsMean', `${path}.drawMsMean`, {}, errors);
    }
  }
  for (const key of ['gpuMs', 'frameIntervalP95']) {
    const field = readOwn(section, key);
    if (field.present && field.value === null) {
      addError(errors, 'invalid-type', `scroll.${key}`, `scroll.${key} 为 null（not-measured）；正式 bundle 必须给出实测值`);
      continue;
    }
    checkNumberField(section, key, `scroll.${key}`, {}, errors);
  }
}

function validateDisclosureInput(disclosure, envViewport, errors) {
  if (!isStrictPlainObject(disclosure)) {
    addError(errors, 'invalid-type', 'disclosure', `disclosure 必须为对象（收到 ${describe(disclosure)}）`);
    return null;
  }
  rejectSnakeAliases(disclosure, 'disclosure', DISCLOSURE_SNAKE_ALIASES, errors);
  checkForbiddenExemptionKeysTopLevel(disclosure, 'disclosure', errors);

  const tierField = readOwn(disclosure, 'tierCounts');
  if (!tierField.present) {
    addError(errors, 'missing-field', 'disclosure.tierCounts', '缺少必需字段 disclosure.tierCounts');
  } else if (!isStrictPlainObject(tierField.value)) {
    addError(errors, 'invalid-type', 'disclosure.tierCounts', 'disclosure.tierCounts 必须为对象');
  } else {
    rejectSnakeAliases(tierField.value, 'disclosure.tierCounts', TIER_COUNTS_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(tierField.value, 'disclosure.tierCounts', errors);
    for (const key of ['slotPatch', 'componentLocal', 'domFallback', 'pinnedL3']) {
      checkNumberField(tierField.value, key, `disclosure.tierCounts.${key}`, { integer: true }, errors);
    }
  }

  let dprReadback = null;
  const rbField = readOwn(disclosure, 'dprReadback');
  if (!rbField.present) {
    addError(errors, 'missing-field', 'disclosure.dprReadback', '缺少必需字段 disclosure.dprReadback');
  } else if (!isStrictPlainObject(rbField.value)) {
    addError(errors, 'invalid-type', 'disclosure.dprReadback', 'disclosure.dprReadback 必须为对象（键 "1"/"2"）');
  } else {
    dprReadback = {};
    for (const dpr of ['1', '2']) {
      const entryPath = `disclosure.dprReadback.${dpr}`;
      const entry = rbField.value[dpr];
      if (!isStrictPlainObject(entry)) {
        addError(errors, 'missing-field', entryPath, `缺少必需字段 ${entryPath}`);
        continue;
      }
      rejectSnakeAliases(entry, entryPath, DPR_READBACK_ENTRY_SNAKE_ALIASES, errors);
      checkForbiddenExemptionKeysTopLevel(entry, entryPath, errors);
      const dprValue = checkNumberField(entry, 'devicePixelRatio', `${entryPath}.devicePixelRatio`, {}, errors);
      if (dprValue !== null && dprValue !== Number(dpr)) {
        addError(errors, 'invalid-value', `${entryPath}.devicePixelRatio`, `${entryPath}.devicePixelRatio 必须等于 ${dpr}（实际回读 DPR 双测，收到 ${dprValue}）`);
      }
      const scale = checkNumberField(entry, 'renderScale', `${entryPath}.renderScale`, { positive: true }, errors);
      if (scale !== null && envViewport) {
        const expected = computeM1ExpectedRenderScale({ dpr: Number(dpr), width: envViewport.width, height: envViewport.height });
        if (Math.abs(scale - expected) > 1e-6) {
          addError(
            errors,
            'dpr-readback-mismatch',
            `${entryPath}.renderScale`,
            `${entryPath}.renderScale 必须等于默认公式 min(2,max(1,dpr))（像素预算 2200000）的 ${expected}（DPR=${dpr}, viewport=${envViewport.width}x${envViewport.height}，收到 ${scale}）`,
          );
        }
      }
      dprReadback[dpr] = { devicePixelRatio: dprValue, renderScale: scale };
    }
  }

  let golden = null;
  const goldenField = readOwn(disclosure, 'golden');
  if (!goldenField.present) {
    addError(errors, 'missing-field', 'disclosure.golden', '缺少必需字段 disclosure.golden');
  } else if (!isStrictPlainObject(goldenField.value)) {
    addError(errors, 'invalid-type', 'disclosure.golden', 'disclosure.golden 必须为对象');
  } else {
    const g = goldenField.value;
    const gp = 'disclosure.golden';
    rejectSnakeAliases(g, gp, DISCLOSURE_GOLDEN_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(g, gp, errors);
    let provenance = null;
    const provField = readOwn(g, 'provenance');
    if (!provField.present) {
      addError(errors, 'missing-field', `${gp}.provenance`, `缺少必需字段 ${gp}.provenance`);
    } else if (typeof provField.value !== 'string') {
      addError(errors, 'invalid-type', `${gp}.provenance`, `${gp}.provenance 必须为字符串`);
    } else if (provField.value !== M1_GOLDEN_PROVENANCE_OFFICIAL) {
      addError(errors, 'golden-provenance-invalid', `${gp}.provenance`, `golden 只能溯源原版 Chrome：provenance 必须等于 ${JSON.stringify(M1_GOLDEN_PROVENANCE_OFFICIAL)}（收到 ${describe(provField.value)}）`);
    } else {
      provenance = provField.value;
    }
    let goldenKind = null;
    const kindField = readOwn(g, 'goldenKind');
    if (!kindField.present) {
      addError(errors, 'golden-kind-missing', `${gp}.goldenKind`, `缺少必需字段 ${gp}.goldenKind（正式装配要求 goldenKind === ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}）`);
    } else if (typeof kindField.value !== 'string') {
      addError(errors, 'invalid-type', `${gp}.goldenKind`, `${gp}.goldenKind 必须为字符串`);
    } else if (kindField.value !== M1_GOLDEN_KIND_OFFICIAL) {
      addError(errors, 'golden-kind-invalid', `${gp}.goldenKind`, `goldenKind 必须等于 ${JSON.stringify(M1_GOLDEN_KIND_OFFICIAL)}（拒绝 dom-mirror 等合成参考证据，收到 ${describe(kindField.value)}）`);
    } else {
      goldenKind = kindField.value;
    }
    const goldenSource = optionalNonEmptyStringField(g, 'goldenSource', `${gp}.goldenSource`, errors);
    const goldenCorpusHash = optionalNonEmptyStringField(g, 'goldenCorpusHash', `${gp}.goldenCorpusHash`, errors);
    golden = { provenance, goldenKind, goldenSource, goldenCorpusHash };
  }

  const glField = readOwn(disclosure, 'glCounting');
  if (!glField.present) {
    addError(errors, 'missing-field', 'disclosure.glCounting', '缺少必需字段 disclosure.glCounting');
  } else if (!isStrictPlainObject(glField.value)) {
    addError(errors, 'invalid-type', 'disclosure.glCounting', 'disclosure.glCounting 必须为对象');
  } else {
    const g = glField.value;
    const gp = 'disclosure.glCounting';
    rejectSnakeAliases(g, gp, GL_COUNTING_SNAKE_ALIASES, errors);
    checkForbiddenExemptionKeysTopLevel(g, gp, errors);
    checkNonEmptyStringField(g, 'source', `${gp}.source`, errors);
    checkNonEmptyStringField(g, 'method', `${gp}.method`, errors);
    const threeField = readOwn(g, 'threeExcluded');
    if (!threeField.present) {
      addError(errors, 'missing-field', `${gp}.threeExcluded`, `缺少必需字段 ${gp}.threeExcluded`);
    } else if (typeof threeField.value !== 'boolean') {
      addError(errors, 'invalid-type', `${gp}.threeExcluded`, `${gp}.threeExcluded 必须为布尔值`);
    } else if (threeField.value !== true) {
      addError(errors, 'gl-three-not-excluded', `${gp}.threeExcluded`, 'GL 计数必须显式剔除 Three（threeExcluded=true）');
    }
  }

  let bootPrewarm = null;
  let bootPrewarmPresent = false;
  const bootField = readOwn(disclosure, 'bootPrewarm');
  if (bootField.present) {
    bootPrewarmPresent = true;
    const bootResult = validateM1BootPrewarmDisclosure(bootField.value, {
      basePath: M1_FORMAL_BOOT_PREWARM_EXTENSION_PATH,
      source: 'bundle-assembly',
    });
    if (!bootResult.ok) {
      for (const e of bootResult.errors) addError(errors, e.code, e.path, e.message);
    } else {
      bootPrewarm = bootResult.value;
    }
  }

  return { golden, dprReadback, bootPrewarm, bootPrewarmPresent };
}

function crossCheckDprReadback(visualDpr, disclosureDpr, errors) {
  if (!visualDpr || !disclosureDpr) return;
  for (const dpr of ['1', '2']) {
    const a = visualDpr[dpr];
    const b = disclosureDpr[dpr];
    if (!a || !b) continue;
    for (const field of ['devicePixelRatio', 'renderScale']) {
      if (typeof a[field] === 'number' && typeof b[field] === 'number' && Math.abs(a[field] - b[field]) > 1e-9) {
        addError(
          errors,
          'dpr-readback-mismatch',
          `disclosure.dprReadback.${dpr}.${field}`,
          `disclosure.dprReadback.${dpr}.${field}=${b[field]} 与视觉证据臂 dprReadback 的 ${a[field]} 不一致`,
        );
      }
    }
  }
}

function crossCheckGolden(visualGolden, disclosureGolden, errors) {
  if (!visualGolden || !disclosureGolden) return;
  if (visualGolden.provenance !== null && disclosureGolden.provenance !== null
    && visualGolden.provenance !== disclosureGolden.provenance) {
    addError(errors, 'golden-identity-conflict', 'disclosure.golden.provenance', `disclosure.golden.provenance=${JSON.stringify(disclosureGolden.provenance)} 与视觉证据臂的 ${JSON.stringify(visualGolden.provenance)} 不一致`);
  }
  if (visualGolden.goldenKind !== null && disclosureGolden.goldenKind !== null
    && visualGolden.goldenKind !== disclosureGolden.goldenKind) {
    addError(errors, 'golden-identity-conflict', 'disclosure.golden.goldenKind', `disclosure.golden.goldenKind=${JSON.stringify(disclosureGolden.goldenKind)} 与视觉证据臂的 ${JSON.stringify(visualGolden.goldenKind)} 不一致`);
  }
  if (visualGolden.goldenSource !== null && disclosureGolden.goldenSource !== null
    && visualGolden.goldenSource !== disclosureGolden.goldenSource) {
    addError(errors, 'golden-identity-conflict', 'disclosure.golden.goldenSource', 'disclosure.golden.goldenSource 与视觉证据臂不一致');
  }
  if (visualGolden.goldenCorpusHash !== null && disclosureGolden.goldenCorpusHash !== null
    && visualGolden.goldenCorpusHash !== disclosureGolden.goldenCorpusHash) {
    addError(errors, 'golden-identity-conflict', 'disclosure.golden.goldenCorpusHash', 'disclosure.golden.goldenCorpusHash 与视觉证据臂不一致');
  }
}

// outerMeta is consumed and passed through; evaluateCleanWindow is used ONLY to detect
// contradictions between the self-reported window claims and the clean-window checks.
// No windowValid value is computed, written or returned for the bundle.
function validateOuterMetaInput(outerMeta, errors) {
  if (!isStrictPlainObject(outerMeta)) {
    addError(errors, 'invalid-type', 'outerMeta', `outerMeta 必须为干净窗原始元数据对象（收到 ${describe(outerMeta)}）`);
    return null;
  }
  checkForbiddenExemptionKeysTopLevel(outerMeta, 'outerMeta', errors);
  rejectSnakeAliases(outerMeta, 'outerMeta', OUTER_META_SNAKE_ALIASES, errors);
  const probesField = readOwn(outerMeta, 'probes');
  if (probesField.present && isStrictPlainObject(probesField.value)) {
    const probes = probesField.value;
    rejectSnakeAliases(probes, 'outerMeta.probes', PROBES_SNAKE_ALIASES, errors);
    for (const probeName of ['preWindow', 'postWindow', 'preLock']) {
      if (isStrictPlainObject(probes[probeName])) {
        rejectSnakeAliases(probes[probeName], `outerMeta.probes.${probeName}`, PROBE_SNAKE_ALIASES, errors);
      }
    }
  }

  let verdict;
  try {
    verdict = evaluateCleanWindow({ outerMeta });
  } catch (error) {
    addError(errors, 'outer-meta-verification-error', 'outerMeta', `outerMeta 干净窗复核异常：${describe(error && error.message ? error.message : String(error))}`);
    return null;
  }
  if (!verdict || typeof verdict !== 'object') {
    addError(errors, 'outer-meta-verification-error', 'outerMeta', 'evaluateCleanWindow 返回非预期结果');
    return null;
  }
  const failedChecks = Array.isArray(verdict.failedChecks)
    ? verdict.failedChecks.filter((item) => typeof item === 'string')
    : [];
  const checks = isStrictPlainObject(verdict.checks) ? verdict.checks : {};
  const verifiedWindowValid = verdict.windowValid === true;
  const verifiedExclusiveWindow = verdict.exclusiveWindow === true;

  const windowValidField = readOwn(outerMeta, 'windowValid');
  if (windowValidField.present) {
    if (typeof windowValidField.value !== 'boolean') {
      addError(errors, 'invalid-type', 'outerMeta.windowValid', 'outerMeta.windowValid 必须为布尔值');
    } else if (windowValidField.value !== true) {
      addError(errors, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid', `outerMeta.windowValid=${describe(windowValidField.value)}，正式装配要求干净窗自报为 true`);
    } else if (!verifiedWindowValid) {
      addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.windowValid', `outerMeta 自报 windowValid=true，但 evaluateCleanWindow 复核未通过（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
    }
  }
  const exclusiveField = readOwn(outerMeta, 'exclusiveWindow');
  if (exclusiveField.present) {
    if (typeof exclusiveField.value !== 'boolean') {
      addError(errors, 'invalid-type', 'outerMeta.exclusiveWindow', 'outerMeta.exclusiveWindow 必须为布尔值');
    } else if (exclusiveField.value !== true) {
      addError(errors, 'outer-meta-window-declaration-conflict', 'outerMeta.exclusiveWindow', `outerMeta.exclusiveWindow=${describe(exclusiveField.value)}，正式装配要求独占窗自报为 true`);
    } else if (!verifiedExclusiveWindow) {
      addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.exclusiveWindow', 'outerMeta 自报 exclusiveWindow=true，但 evaluateCleanWindow 复核独占锁证据未满足');
    }
  }
  const failedListField = readOwn(outerMeta, 'windowValidFailedChecks');
  if (failedListField.present) {
    if (!Array.isArray(failedListField.value)) {
      addError(errors, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks', 'outerMeta.windowValidFailedChecks 必须为数组');
    } else if (failedListField.value.length > 0) {
      addError(errors, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks', `outerMeta.windowValidFailedChecks 非空（${failedListField.value.length} 项），与正式干净窗结论矛盾`);
    } else if (failedChecks.length > 0) {
      addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.windowValidFailedChecks', `outerMeta 自报空失败列表，但 evaluateCleanWindow 检出失败：${failedChecks.join(', ')}`);
    }
  }
  const checksField = readOwn(outerMeta, 'windowValidChecks');
  if (checksField.present) {
    if (!isStrictPlainObject(checksField.value)) {
      addError(errors, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidChecks', 'outerMeta.windowValidChecks 必须为检查结果对象');
    } else {
      const selfChecks = checksField.value;
      for (const key of Object.keys(selfChecks)) {
        const p = `outerMeta.windowValidChecks.${key}`;
        if (selfChecks[key] === false) {
          addError(errors, 'outer-meta-failed-checks-conflict', p, `${p}=false，与干净窗复核通过结论矛盾`);
        } else if (selfChecks[key] === true && failedChecks.includes(key)) {
          addError(errors, 'outer-meta-self-report-conflict', p, `${p}=true，但 evaluateCleanWindow 复核该检查失败`);
        }
      }
    }
  }
  const probesPassField = readOwn(outerMeta, 'probesPass');
  if (probesPassField.present && probesPassField.value === true && checks.probesPass === false) {
    addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.probesPass', 'outerMeta 自报 probesPass=true，但 evaluateCleanWindow 复核探针检查失败');
  }
  const allLoadsField = readOwn(outerMeta, 'allLoadsOk');
  if (allLoadsField.present && allLoadsField.value === true && checks.allLoadsOk === false) {
    addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.allLoadsOk', 'outerMeta 自报 allLoadsOk=true，但 evaluateCleanWindow 复核负载条件失败');
  }
  const fatalField = readOwn(outerMeta, 'fatalError');
  if (fatalField.present) {
    const fatal = fatalField.value;
    if (fatal !== null && fatal !== undefined && fatal !== false && fatal !== '') {
      addError(errors, 'outer-meta-fatal-error', 'outerMeta.fatalError', `outerMeta 记录了 fatalError=${describe(fatal)}，拒绝装配正式 bundle`);
    }
  }
  return { verifiedWindowValid, verifiedExclusiveWindow, failedChecks };
}

/**
 * Assemble an audit-m1-measurement-bundle/1 measurement bundle from all M1 arms.
 * Pure, fail-closed, deep-frozen independent output; inputs are never mutated.
 * @param {object} input
 * @param {{ generatedAt?: string }} [options]
 * @returns {{ ok: boolean, schemaVersion: string, bundleSchemaVersion: string,
 *   bundle: object | null, outerMeta: object | null,
 *   errors: Array<{ source: string, code: string, path: string, message: string }>,
 *   warnings: string[] }}
 */
export function assembleM1FormalMeasurementBundle(input, options = {}) {
  const errors = [];
  const warnings = [];
  const fail = () => deepFreeze({
    ok: false,
    schemaVersion: M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
    bundleSchemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundle: null,
    outerMeta: null,
    errors,
    warnings,
  });

  if (input === undefined) {
    addError(errors, 'missing-input', '$', '缺少必需输入 input（M1 正式 bundle 装配输入）');
    return fail();
  }
  const cloneErrors = [];
  const cloned = cloneStrictJson(input, '', cloneErrors);
  if (cloneErrors.length > 0) {
    errors.push(...cloneErrors);
    return fail();
  }
  if (!isStrictPlainObject(cloned)) {
    addError(errors, 'invalid-type', '$', `装配输入必须为普通对象（收到 ${describe(cloned)}）`);
    return fail();
  }

  for (const key of Object.keys(cloned)) {
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      addError(errors, 'forbidden-exemption-field', key, `输入禁止携带正式 M1 豁免声明字段 ${key}`);
      continue;
    }
    if (hasOwn(ROOT_SNAKE_ALIASES, key)) {
      addError(errors, 'snake-case-alias', key, `输入根字段只接受 canonical camelCase ${ROOT_SNAKE_ALIASES[key]}，拒绝 snake_case 别名 ${key}`);
      continue;
    }
    if (!M1_ASSEMBLY_ROOT_KEYS.includes(key)) {
      addError(errors, 'unexpected-field', key, `未知输入字段 ${key}（只接受 ${M1_ASSEMBLY_ROOT_KEYS.join(', ')}）`);
    }
  }

  let generatedAt = null;
  const inputGeneratedAt = readOwn(cloned, 'generatedAt');
  const optionGeneratedAt = isStrictPlainObject(options) ? readOwn(options, 'generatedAt') : { present: false, value: undefined };
  if (inputGeneratedAt.present) generatedAt = inputGeneratedAt.value;
  else if (optionGeneratedAt.present) generatedAt = optionGeneratedAt.value;
  else generatedAt = new Date().toISOString();
  if (typeof generatedAt !== 'string' || generatedAt.trim().length === 0 || Number.isNaN(Date.parse(generatedAt))) {
    addError(errors, 'invalid-generated-at', 'generatedAt', `generatedAt 必须为可解析时间字符串（收到 ${describe(generatedAt)}）`);
  }

  let outerMetaStatus = null;
  if (!hasOwn(cloned, 'outerMeta')) {
    addError(errors, 'missing-input', 'outerMeta', '缺少必需输入 outerMeta（干净窗原始元数据须单独提供，禁止仅凭自报 windowValid=true）');
  } else {
    outerMetaStatus = validateOuterMetaInput(cloned.outerMeta, errors);
  }
  if (outerMetaStatus && outerMetaStatus.verifiedWindowValid === false) {
    warnings.push(`outerMeta 未见自报冲突，但 evaluateCleanWindow 复核 windowValid=false（failedChecks=${outerMetaStatus.failedChecks.join(', ') || 'unknown'}）；本装配不重算 windowValid，正式裁决由 producer/evaluator 负责`);
  }

  let manifestIdentity = null;
  if (!hasOwn(cloned, 'manifest')) {
    addError(errors, 'missing-input', 'manifest', '缺少必需输入 manifest（绑定正式环境清单）');
  } else {
    manifestIdentity = validateManifestInput(cloned.manifest, errors);
  }

  let envIdentity = null;
  if (!hasOwn(cloned, 'environment')) {
    addError(errors, 'missing-input', 'environment', '缺少必需输入 environment（伴生环境声明）');
  } else {
    envIdentity = validateEnvironmentInput(cloned.environment, errors);
    if (envIdentity && manifestIdentity) {
      compareEnvIdentity(envIdentity, 'environment', manifestIdentity, errors);
    }
  }

  if (!hasOwn(cloned, 'evidenceLayers')) {
    addError(errors, 'missing-input', 'evidenceLayers', '缺少必需输入 evidenceLayers（伴生证据分层）');
  } else {
    validateEvidenceLayersInput(cloned.evidenceLayers, errors);
  }

  let disclosureInfo = null;
  if (!hasOwn(cloned, 'disclosure')) {
    addError(errors, 'missing-input', 'disclosure', '缺少必需输入 disclosure（伴生披露）');
  } else {
    disclosureInfo = validateDisclosureInput(cloned.disclosure, envIdentity ? envIdentity.viewport : null, errors);
  }

  const sections = {};
  if (hasOwn(cloned, 'mountir')) {
    if (!isStrictPlainObject(cloned.mountir)) {
      addError(errors, 'invalid-type', 'mountir', 'mountir 容器必须为对象（只放 coldMount/hudL1/glDraw/scroll 测量段）');
    } else {
      for (const key of Object.keys(cloned.mountir)) {
        if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
          addError(errors, 'forbidden-exemption-field', `mountir.${key}`, `mountir 容器禁止携带豁免声明字段 ${key}`);
          continue;
        }
        if (hasOwn(MOUNTIR_SNAKE_ALIASES, key)) {
          addError(errors, 'snake-case-alias', `mountir.${key}`, `mountir 容器只接受 canonical camelCase ${MOUNTIR_SNAKE_ALIASES[key]}，拒绝 snake_case 别名 ${key}`);
          continue;
        }
        if (!M1_ASSEMBLY_SECTION_NAMES.includes(key)) {
          addError(errors, 'unexpected-field', `mountir.${key}`, `mountir 容器不接受字段 ${key}（只放 ${M1_ASSEMBLY_SECTION_NAMES.join(', ')}）`);
        }
      }
    }
  }
  for (const name of M1_ASSEMBLY_SECTION_NAMES) {
    const topPresent = hasOwn(cloned, name);
    const nestedPresent = isStrictPlainObject(cloned.mountir) && hasOwn(cloned.mountir, name);
    if (topPresent && nestedPresent) {
      addError(errors, 'duplicate-input', `mountir.${name}`, `测量段 ${name} 同时在顶层与 mountir 容器提供（拒绝重复输入源）`);
      continue;
    }
    if (!topPresent && !nestedPresent) {
      addError(errors, 'missing-input', name, `缺少必需输入 ${name}（mountIR / glDraw / scroll 测量段）`);
      continue;
    }
    sections[name] = topPresent ? cloned[name] : cloned.mountir[name];
  }
  if (hasOwn(sections, 'coldMount')) validateColdMountSection(sections.coldMount, errors);
  if (hasOwn(sections, 'hudL1')) validateHudL1Section(sections.hudL1, errors);
  if (hasOwn(sections, 'glDraw')) validateGlDrawSection(sections.glDraw, errors);
  if (hasOwn(sections, 'scroll')) validateScrollSection(sections.scroll, errors);

  const hasVisualEvidence = hasOwn(cloned, 'visualEvidence');
  const presentRawArms = M1_ASSEMBLY_VISUAL_ARM_NAMES.filter((name) => hasOwn(cloned, name));
  let visual = null;
  if (hasVisualEvidence && presentRawArms.length > 0) {
    addError(errors, 'duplicate-input', 'visualEvidence', `visualEvidence 与原始视觉证据臂（${presentRawArms.join(', ')}）同时提供（拒绝重复/歧义输入源）`);
  } else if (hasVisualEvidence) {
    visual = validateVisualEvidenceResult(cloned.visualEvidence, manifestIdentity, errors);
  } else {
    const missingArms = M1_ASSEMBLY_VISUAL_ARM_NAMES.filter((name) => !hasOwn(cloned, name));
    for (const name of missingArms) {
      addError(errors, 'missing-evidence', name, `缺少必需视觉证据臂 ${name}（box/vsChrome/irVsOld 三臂缺一不可，或改为提供 visualEvidence adapter 结果）`);
    }
    if (missingArms.length === 0) {
      const armGolden = validateRawVisualArms(cloned, manifestIdentity, errors);
      let adapterResult = null;
      try {
        adapterResult = normalizeVisualEvidence({
          manifest: cloned.manifest,
          box: cloned.box,
          vsChrome: cloned.vsChrome,
          irVsOld: cloned.irVsOld,
        });
      } catch (error) {
        addError(errors, 'visual-adapter-error', 'visualEvidence', `视觉证据 adapter 抛错：${describe(error && error.message ? error.message : String(error))}`);
      }
      if (adapterResult !== null) {
        if (adapterResult && adapterResult.ok === true) {
          visual = extractVisualMetrics(adapterResult.measurements, '', errors, { requireGoldenKind: false });
          if (visual && visual.golden) {
            visual.golden.goldenKind = armGolden.goldenKind;
            visual.golden.goldenSource = combineGoldenField(visual.golden.goldenSource, armGolden.goldenSource, 'vsChrome.goldenSource', 'adapter 结果与 vsChrome 臂', errors);
            visual.golden.goldenCorpusHash = combineGoldenField(visual.golden.goldenCorpusHash, armGolden.goldenCorpusHash, 'vsChrome.goldenCorpusHash', 'adapter 结果与 vsChrome 臂', errors);
          }
        } else if (adapterResult && Array.isArray(adapterResult.errors)) {
          pushAdapterErrors(errors, adapterResult.errors);
        } else {
          addError(errors, 'visual-adapter-error', 'visualEvidence', 'normalizeVisualEvidence 返回非预期结果');
        }
      }
    }
  }

  if (visual && disclosureInfo) {
    crossCheckGolden(visual.golden, disclosureInfo.golden, errors);
    crossCheckDprReadback(visual.dprReadback, disclosureInfo.dprReadback, errors);
  }

  if (errors.length > 0) return fail();

  const disclosureOut = disclosureInfo && disclosureInfo.bootPrewarmPresent
    ? { ...cloned.disclosure, bootPrewarm: disclosureInfo.bootPrewarm }
    : cloned.disclosure;
  const bundle = {
    schemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    generatedAt,
    environment: cloned.environment,
    evidenceLayers: cloned.evidenceLayers,
    disclosure: disclosureOut,
    coldMount: sections.coldMount,
    hudL1: sections.hudL1,
    box: visual.box,
    vsChrome: visual.vsChrome,
    irVsOld: visual.irVsOld,
    glDraw: sections.glDraw,
    scroll: sections.scroll,
  };

  const normalized = normalizeM1MeasurementBundle(bundle);
  if (!normalized || normalized.ok !== true) {
    const normErrors = normalized && Array.isArray(normalized.errors) ? normalized.errors : [];
    if (normErrors.length === 0) {
      addError(errors, 'bundle-normalization-failed', '$', 'normalizeM1MeasurementBundle 未通过（无具体错误）');
    } else {
      for (const e of normErrors) {
        const code = e && typeof e.code === 'string' && e.code.length > 0 ? `normalizer:${e.code}` : 'bundle-normalization-failed';
        const path = e && typeof e.path === 'string' && e.path.length > 0 ? e.path : '$';
        const message = e && typeof e.message === 'string' ? `bundle 归一化校验失败：${e.message}` : 'bundle 归一化校验失败';
        addError(errors, code, path, message);
      }
    }
  }

  const candidateReport = {
    schemaVersion: M1_FORMAL_SCHEMA_VERSION,
    kind: M1_FORMAL_REPORT_KIND,
    milestone: M1_FORMAL_MILESTONE,
    generatedAt,
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: cloned.outerMeta,
    environment: bundle.environment,
    evidenceLayers: bundle.evidenceLayers,
    disclosure: bundle.disclosure,
    coldMount: bundle.coldMount,
    hudL1: bundle.hudL1,
    box: bundle.box,
    vsChrome: bundle.vsChrome,
    irVsOld: bundle.irVsOld,
    glDraw: bundle.glDraw,
    scroll: bundle.scroll,
  };
  let schemaResult = null;
  try {
    schemaResult = validateM1ReportSchema(candidateReport);
  } catch (error) {
    addError(errors, 'schema-validation-error', '$', `validateM1ReportSchema 抛错：${describe(error && error.message ? error.message : String(error))}`);
  }
  if (schemaResult && schemaResult.ok !== true && Array.isArray(schemaResult.errors)) {
    for (const e of schemaResult.errors) {
      const code = e && typeof e.code === 'string' && e.code.length > 0 ? e.code : 'schema-error';
      const path = e && typeof e.path === 'string' && e.path.length > 0 ? e.path : '$';
      const message = e && typeof e.message === 'string' ? `schema 校验失败：${e.message}` : 'schema 校验失败';
      addError(errors, code, path, message);
    }
  }

  if (errors.length > 0) return fail();

  return deepFreeze({
    ok: true,
    schemaVersion: M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
    bundleSchemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundle: deepFreeze(bundle),
    outerMeta: deepFreeze(cloned.outerMeta),
    errors,
    warnings,
  });
}

export const M1_BUNDLE_ASSEMBLY = Object.freeze({
  schemaVersion: M1_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
  kind: M1_BUNDLE_ASSEMBLY_KIND,
  bundleSchemaVersion: M1_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  goldenKind: M1_GOLDEN_KIND_OFFICIAL,
  goldenProvenance: M1_GOLDEN_PROVENANCE_OFFICIAL,
  sectionNames: M1_ASSEMBLY_SECTION_NAMES,
  visualArmNames: M1_ASSEMBLY_VISUAL_ARM_NAMES,
  rootInputKeys: M1_ASSEMBLY_ROOT_KEYS,
});
