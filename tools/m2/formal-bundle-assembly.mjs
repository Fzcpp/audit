// M354: assemble the M2 formal measurement bundle (audit-m2-measurement-bundle/1)
// from the single clean-window arm outputs (M338 step 7 / M334 G5 M2 edition).
// Pure JS / browser-safe: no node:* imports, no DOM access, no file writes.
//
// Input (canonical camelCase keys only; snake_case aliases are rejected):
//   outerMeta     raw clean-window metadata (passed through unchanged; evaluateCleanWindow
//                 is used ONLY to detect self-report conflicts, never to recompute or write a
//                 windowValid claim into the bundle)
//   generatedAt?  bundle timestamp (must be parseable when provided; defaults to now)
//   coldDeck      EITHER the M344 `audit-m2-cold-deck-timing/1` report from
//                 buildColdDeckTimingReport (ABBA / native sample rules / outerMetaCheck /
//                 intervalRuling are re-checked against the measured distributions and the
//                 locked M2_THRESHOLDS) OR a canonical M339 coldDeck section
//                 ({ frameMs, wallToSettled, syncMs, rowT, nativeDist }).
//                 The formal schema scalars coldDeck.syncMs / coldDeck.rowT (and nativeDist's
//                 optional ones) are taken from the arm's median summary of the same metric.
//   p0            EITHER a canonical M339 p0 section ({ games, snapshot, events }) OR an
//                 M343 `m2-dom-p0-optin/1` report whose p0Projection declares
//                 formalSchemaCompliant === true with measured onlyReference/onlyAdapted.
//                 The current M343 partial projection (formalSchemaCompliant=false,
//                 onlyReference/onlyAdapted=null) is rejected fail-closed — never filled with 0.
//   pageErrors    EITHER the M349 `{ ok, section, errors, warnings }` builder result OR a
//                 canonical M339 pageErrors section (9-game sweep, all five channels,
//                 measured=true required; missing = unknown is rejected, never green).
//   circuitDrill  EITHER an M340/M352 `circuit-drill/1` section (mapped through the M339
//                 schema adapter; red/skipped/degraded/contradictory drills are rejected)
//                 OR a canonical M339 flat circuitDrill node.
//   environment   formal env manifest (win32 + Chrome 159 + AMD D3D11 + bundle/wasm sha256
//                 + git SHA); arm environment declarations (M343 report environment,
//                 circuit-drill browser environment) must not conflict with it
//   evidenceLayers  measured / estimatedOrInference / unverified string arrays
//   disclosure    ignoreRects=false, the ruled #floaters child-subtree region, the two ruled
//                 live fields (and optional tierCounts)
//   tierCounts?   structure disclosure { slotPatch, componentLocal, domFallback, pinnedL3 }
//                 (also accepted inside disclosure; conflicting duplicates are rejected)
//   intervalRuling? optional declared zone ruling for the canonical coldDeck path
//                 (coldDeck arm reports already carry their own; duplicate input is rejected)
//
// Output: { ok, schemaVersion, bundleSchemaVersion, bundle, outerMeta, errors, warnings }
//   - bundle is the canonical audit-m2-measurement-bundle/1 object the M346 producer accepts
//     (schemaVersion, kind, generatedAt, coldDeck, p0, pageErrors, circuitDrill, env,
//     evidenceLayers, disclosure, optional tierCounts / intervalRuling). outerMeta is returned
//     separately for the producer `outerMeta` input; the bundle carries no window claims.
//   - Fail-closed: missing/malformed sections, non-finite numbers, prototype-inherited or
//     null-prototype objects, throwing getters, snake_case aliases, duplicate/conflicting
//     sources, cross-arm game-set mismatches, environment conflicts, incomplete/red arm
//     protocol evidence and tampered gate values (declared zones, totals, missing lists,
//     allZero flags, self-reported pass flags contradicting measurements) are rejected with
//     structured errors; nothing is defaulted or fabricated.
//   - Over-gate measurement values (slow timings, failed P0 counts, non-zero pageErrors) are
//     honest red evidence: they may be assembled and are rejected by the M339 evaluator after
//     the M346 producer builds the report — assembly never turns them green.
//   - The returned result, bundle and outerMeta are deep-frozen independent copies; inputs are
//     never mutated.

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_THRESHOLDS,
  M2_INTERVAL_ZONES,
  M2_FORMAL_CIRCUIT_RULES,
  M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION,
  M2_FORMAL_ENV_RULES,
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  validateM2ReportSchema,
  toM2FormalCircuitSection,
} from './formal-gate-schema.mjs';
import {
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
  M2_MEASUREMENT_SECTION_NAMES,
  M2_COMPANION_INPUT_NAMES,
  M2_TIER_COUNT_KEYS,
  normalizeM2MeasurementBundle,
} from './formal-gate-producer.mjs';

export const M2_BUNDLE_ASSEMBLY_SCHEMA_VERSION = 'audit-m2-bundle-assembly/1';
export const M2_BUNDLE_ASSEMBLY_KIND = 'audit-m2-bundle-assembly';
export const M2_COLD_DECK_ARM_SCHEMA_VERSION = 'audit-m2-cold-deck-timing/1';
export const M2_OPTIN_P0_SCHEMA_VERSION = 'm2-dom-p0-optin/1';
export const M2_CIRCUIT_DRILL_SOURCE_SCHEMA_VERSION = M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION;
export const M2_COLD_DECK_MIN_SAMPLES_PER_ARM = 8;
export const M2_COLD_DECK_NATIVE_MIN_SAMPLES = 8;

export const M2_ASSEMBLY_SECTION_NAMES = Object.freeze([...M2_MEASUREMENT_SECTION_NAMES]);
export const M2_ASSEMBLY_COMPANION_INPUT_NAMES = Object.freeze(['environment', 'evidenceLayers', 'disclosure']);
export const M2_ASSEMBLY_ROOT_KEYS = Object.freeze([
  'outerMeta',
  'generatedAt',
  'coldDeck',
  'p0',
  'pageErrors',
  'circuitDrill',
  'environment',
  'evidenceLayers',
  'disclosure',
  'tierCounts',
  'intervalRuling',
]);
export const M2_ASSEMBLY_REQUIRED_ROOT_KEYS = Object.freeze([
  'outerMeta',
  'coldDeck',
  'p0',
  'pageErrors',
  'circuitDrill',
  'environment',
  'evidenceLayers',
  'disclosure',
]);

const M2_GAME_SET = new Set(M2_FORMAL_GAMES);
const VALID_ZONES = Object.freeze([
  M2_INTERVAL_ZONES.targetPass,
  M2_INTERVAL_ZONES.upperEdge,
  M2_INTERVAL_ZONES.noGo,
]);
const COLD_DECK_METRICS = Object.freeze(['frameMs', 'wallToSettled']);
const TIER_COUNT_KEY_LIST = Object.freeze([...M2_TIER_COUNT_KEYS]);

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CLONE_DEPTH = 64;
const MAX_ARRAY_LENGTH = 1_000_000;

const FORBIDDEN_SELF_ATTESTATION_KEYS = Object.freeze([
  'formalPass',
  'accepted',
  'verdict',
  'gatePass',
  'milestonePass',
  'milestoneGo',
  'formalGatePass',
  'allGatesPass',
  'pass',
]);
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

const ROOT_SNAKE_ALIASES = Object.freeze({
  outer_meta: 'outerMeta',
  generated_at: 'generatedAt',
  cold_deck: 'coldDeck',
  page_errors: 'pageErrors',
  circuit_drill: 'circuitDrill',
  evidence_layers: 'evidenceLayers',
  tier_counts: 'tierCounts',
  interval_ruling: 'intervalRuling',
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

// ---------------------------------------------------------------------------
// Basics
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

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isNonWhitespaceString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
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

function joinPath(base, key) {
  if (!base) return String(key);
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

function ownField(obj, key) {
  if (!isPlainObject(obj) || !hasOwn(obj, key)) return { present: false, value: undefined };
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

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    return json === undefined ? 'null' : json;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    parts.push(`${JSON.stringify(key)}:${canonicalStringify(value[key])}`);
  }
  return `{${parts.join(',')}}`;
}

// Strict JSON single-read clone: rejects non-finite numbers, undefined/functions/symbols/bigint,
// cycles, dangerous keys, throwing getters, sparse arrays, extra array properties and every
// object whose prototype is not Object.prototype (inherited prototypes, class instances, Date
// and Object.create(null) are all rejected). Each field is read exactly once so a stateful
// getter cannot flip values between validation and output.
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
    let isArr;
    try {
      isArr = Array.isArray(value);
    } catch {
      addError(errors, 'unreadable-field', path, `${path || '$'} 无法判定数组形态`);
      return undefined;
    }
    if (isArr) {
      let keys;
      try {
        keys = Object.keys(value);
      } catch {
        addError(errors, 'unreadable-field', path, `${path || '$'} 无法枚举数组键`);
        return undefined;
      }
      let len;
      try {
        len = value.length;
      } catch {
        addError(errors, 'unreadable-field', path, `${path || '$'} length 无法读取（getter/Proxy 抛错）`);
        return undefined;
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || len > MAX_ARRAY_LENGTH) {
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
    if (!isPlainObject(value)) {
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

function rejectUnderscoreKeys(obj, path, errors) {
  if (!isPlainObject(obj)) return;
  for (const key of Object.keys(obj)) {
    if (key.includes('_')) {
      addError(errors, 'snake-case-alias', joinPath(path, key), `${joinPath(path, key)} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
    }
  }
}

function rejectSnakeAliases(obj, path, aliasMap, errors) {
  if (!isPlainObject(obj)) return;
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

function checkKeys(obj, path, allowedKeys, errors) {
  for (const key of Object.keys(obj)) {
    if (allowedKeys.includes(key)) continue;
    if (key.includes('_')) {
      addError(errors, 'snake-case-alias', joinPath(path, key), `${joinPath(path, key)} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
    } else {
      addError(errors, 'unexpected-field', joinPath(path, key), `${joinPath(path, key)} 不是 ${path || '$'} 的规范字段`);
    }
  }
}

function checkForbiddenClaimKeys(obj, path, errors) {
  if (!isPlainObject(obj)) return;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_SELF_ATTESTATION_KEYS.includes(key)) {
      addError(errors, 'forbidden-self-attestation-field', joinPath(path, key), `输入禁止携带裁决自报字段 ${joinPath(path, key)}（结论只能由 M339 evaluator 现场裁决）`);
    } else if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      addError(errors, 'forbidden-exemption-field', joinPath(path, key), `输入禁止携带豁免声明字段 ${joinPath(path, key)}`);
    }
  }
}

function requireField(obj, key, path, errors) {
  const field = ownField(obj, key);
  if (!field.present) {
    addError(errors, 'missing-field', path, `缺少必需字段 ${path}`);
    return null;
  }
  return field;
}

function checkNonEmptyString(obj, key, path, errors) {
  const field = requireField(obj, key, path, errors);
  if (!field) return null;
  if (!isNonEmptyString(field.value)) {
    addError(errors, 'invalid-type', path, `${path} 必须为非空字符串（收到 ${describe(field.value)}）`);
    return null;
  }
  return field.value;
}

function checkNonNegNumber(obj, key, path, errors) {
  const field = requireField(obj, key, path, errors);
  if (!field) return null;
  if (typeof field.value !== 'number') {
    addError(errors, 'invalid-type', path, `${path} 必须为数值（收到 ${describe(field.value)}）`);
    return null;
  }
  if (!isNonNegativeFinite(field.value)) {
    addError(errors, 'invalid-value', path, `${path} 必须为非负有限数值（收到 ${describe(field.value)}）`);
    return null;
  }
  return field.value;
}

function checkNonNegInteger(obj, key, path, errors) {
  const field = requireField(obj, key, path, errors);
  if (!field) return null;
  if (typeof field.value !== 'number') {
    addError(errors, 'invalid-type', path, `${path} 必须为数值（收到 ${describe(field.value)}）`);
    return null;
  }
  if (!isNonNegativeSafeInteger(field.value)) {
    addError(errors, 'invalid-value', path, `${path} 必须为非负整数（收到 ${describe(field.value)}）`);
    return null;
  }
  return field.value;
}

function checkBoolean(obj, key, path, errors) {
  const field = requireField(obj, key, path, errors);
  if (!field) return null;
  if (typeof field.value !== 'boolean') {
    addError(errors, 'invalid-type', path, `${path} 必须为布尔值（收到 ${describe(field.value)}）`);
    return null;
  }
  return field.value;
}

function checkStringArray(value, path, errors, { allowEmpty = true, nonEmptyItems = true } = {}) {
  if (!Array.isArray(value)) {
    addError(errors, 'invalid-type', path, `${path} 必须为字符串数组（收到 ${describe(value)}）`);
    return null;
  }
  if (!allowEmpty && value.length === 0) {
    addError(errors, 'invalid-value', path, `${path} 不能为空数组`);
    return null;
  }
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || (nonEmptyItems && item.length === 0)) {
      addError(errors, 'invalid-type', `${path}[${i}]`, `${path}[${i}] 必须为非空字符串（收到 ${describe(item)}）`);
      return null;
    }
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// outerMeta: pass-through + self-report conflict detection (never recompute)
// ---------------------------------------------------------------------------

function validateOuterMetaInput(outerMeta, errors, warnings) {
  if (!isPlainObject(outerMeta)) {
    addError(errors, 'invalid-type', 'outerMeta', `outerMeta 必须为干净窗原始元数据对象（收到 ${describe(outerMeta)}）`);
    return null;
  }
  rejectSnakeAliases(outerMeta, 'outerMeta', OUTER_META_SNAKE_ALIASES, errors);
  const probesField = ownField(outerMeta, 'probes');
  if (probesField.present && isPlainObject(probesField.value)) {
    const probes = probesField.value;
    rejectSnakeAliases(probes, 'outerMeta.probes', PROBES_SNAKE_ALIASES, errors);
    for (const probeName of ['preWindow', 'postWindow', 'preLock']) {
      if (isPlainObject(probes[probeName])) {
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
  const checks = isPlainObject(verdict.checks) ? verdict.checks : {};
  const verifiedWindowValid = verdict.windowValid === true;
  const verifiedExclusiveWindow = verdict.exclusiveWindow === true;

  const windowValidField = ownField(outerMeta, 'windowValid');
  if (windowValidField.present) {
    if (typeof windowValidField.value !== 'boolean') {
      addError(errors, 'invalid-type', 'outerMeta.windowValid', `outerMeta.windowValid 必须为布尔值（收到 ${describe(windowValidField.value)}）`);
    } else if (windowValidField.value !== true) {
      addError(errors, 'outer-meta-window-declaration-conflict', 'outerMeta.windowValid', `outerMeta.windowValid=${describe(windowValidField.value)}，正式装配要求干净窗自报为 true`);
    } else if (!verifiedWindowValid) {
      addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.windowValid', `outerMeta 自报 windowValid=true，但 evaluateCleanWindow 复核未通过（failedChecks=${failedChecks.join(', ') || 'unknown'}）`);
    }
  }
  const exclusiveField = ownField(outerMeta, 'exclusiveWindow');
  if (exclusiveField.present) {
    if (typeof exclusiveField.value !== 'boolean') {
      addError(errors, 'invalid-type', 'outerMeta.exclusiveWindow', `outerMeta.exclusiveWindow 必须为布尔值（收到 ${describe(exclusiveField.value)}）`);
    } else if (exclusiveField.value !== true) {
      addError(errors, 'outer-meta-window-declaration-conflict', 'outerMeta.exclusiveWindow', `outerMeta.exclusiveWindow=${describe(exclusiveField.value)}，正式装配要求独占窗自报为 true`);
    } else if (!verifiedExclusiveWindow) {
      addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.exclusiveWindow', 'outerMeta 自报 exclusiveWindow=true，但 evaluateCleanWindow 复核独占锁证据未满足');
    }
  }
  const failedListField = ownField(outerMeta, 'windowValidFailedChecks');
  if (failedListField.present) {
    if (!Array.isArray(failedListField.value)) {
      addError(errors, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks', 'outerMeta.windowValidFailedChecks 必须为数组');
    } else if (failedListField.value.length > 0) {
      addError(errors, 'outer-meta-failed-checks-conflict', 'outerMeta.windowValidFailedChecks', `outerMeta.windowValidFailedChecks 非空（${failedListField.value.length} 项），与正式干净窗结论矛盾`);
    } else if (failedChecks.length > 0) {
      addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.windowValidFailedChecks', `outerMeta 自报空失败列表，但 evaluateCleanWindow 检出失败：${failedChecks.join(', ')}`);
    }
  }
  const checksField = ownField(outerMeta, 'windowValidChecks');
  if (checksField.present) {
    if (!isPlainObject(checksField.value)) {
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
  const probesPassField = ownField(outerMeta, 'probesPass');
  if (probesPassField.present && probesPassField.value === true && checks.probesPass === false) {
    addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.probesPass', 'outerMeta 自报 probesPass=true，但 evaluateCleanWindow 复核探针检查失败');
  }
  const allLoadsField = ownField(outerMeta, 'allLoadsOk');
  if (allLoadsField.present && allLoadsField.value === true && checks.allLoadsOk === false) {
    addError(errors, 'outer-meta-self-report-conflict', 'outerMeta.allLoadsOk', 'outerMeta 自报 allLoadsOk=true，但 evaluateCleanWindow 复核负载条件失败');
  }
  const fatalField = ownField(outerMeta, 'fatalError');
  if (fatalField.present) {
    const fatal = fatalField.value;
    if (fatal !== null && fatal !== undefined && fatal !== false && fatal !== '') {
      addError(errors, 'outer-meta-fatal-error', 'outerMeta.fatalError', `outerMeta 记录了 fatalError=${describe(fatal)}，拒绝装配正式 bundle`);
    }
  }
  if (!verifiedWindowValid || !verifiedExclusiveWindow) {
    warnings.push(`outerMeta 未见自报冲突，但 evaluateCleanWindow 复核 windowValid=${verifiedWindowValid} exclusiveWindow=${verifiedExclusiveWindow}（failedChecks=${failedChecks.join(', ') || 'unknown'}）；本装配不重算 windowValid，正式裁决由 producer/evaluator 负责`);
  }
  return { verifiedWindowValid, verifiedExclusiveWindow, failedChecks };
}

// ---------------------------------------------------------------------------
// Interval ruling helpers
// ---------------------------------------------------------------------------

function classifyZone(worst, metric) {
  const thresholds = M2_THRESHOLDS[metric];
  if (worst <= thresholds.target) return M2_INTERVAL_ZONES.targetPass;
  if (worst <= thresholds.upper) return M2_INTERVAL_ZONES.upperEdge;
  return M2_INTERVAL_ZONES.noGo;
}

function approvalValid(approvedBy, decisionRef) {
  return isNonWhitespaceString(approvedBy) && isNonWhitespaceString(decisionRef);
}

function pickRulingEntry(entry) {
  const out = { zone: entry.zone, upperEdgePass: entry.upperEdgePass };
  if (entry.zone === M2_INTERVAL_ZONES.upperEdge) {
    if (isNonWhitespaceString(entry.approvedBy)) out.approvedBy = entry.approvedBy;
    if (isNonWhitespaceString(entry.decisionRef)) out.decisionRef = entry.decisionRef;
  }
  return out;
}

function validateDeclaredIntervalRuling(raw, coldDeckSection, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'intervalRuling', `intervalRuling 必须为对象（frameMs/wallToSettled，收到 ${describe(raw)}）`);
    return null;
  }
  checkKeys(raw, 'intervalRuling', COLD_DECK_METRICS, errors);
  const out = {};
  for (const metric of COLD_DECK_METRICS) {
    const path = `intervalRuling.${metric}`;
    const entryField = requireField(raw, metric, path, errors);
    if (!entryField) continue;
    const entry = entryField.value;
    if (!isPlainObject(entry)) {
      addError(errors, 'invalid-type', path, `${path} 必须为对象（zone/upperEdgePass）`);
      continue;
    }
    checkKeys(entry, path, ['zone', 'upperEdgePass', 'approvedBy', 'decisionRef'], errors);
    const zone = checkNonEmptyString(entry, 'zone', `${path}.zone`, errors);
    if (zone !== null && !VALID_ZONES.includes(zone)) {
      addError(errors, 'invalid-value', `${path}.zone`, `${path}.zone 必须为 ${VALID_ZONES.map((z) => JSON.stringify(z)).join('/')} 之一（收到 ${describe(zone)}）`);
    }
    const upperEdgePass = checkBoolean(entry, 'upperEdgePass', `${path}.upperEdgePass`, errors);
    const approvedByField = ownField(entry, 'approvedBy');
    const decisionRefField = ownField(entry, 'decisionRef');
    let approvedBy = null;
    let decisionRef = null;
    if (approvedByField.present) {
      if (!isNonWhitespaceString(approvedByField.value)) addError(errors, 'invalid-type', `${path}.approvedBy`, `${path}.approvedBy 必须为非空字符串`);
      else approvedBy = approvedByField.value;
    }
    if (decisionRefField.present) {
      if (!isNonWhitespaceString(decisionRefField.value)) addError(errors, 'invalid-type', `${path}.decisionRef`, `${path}.decisionRef 必须为非空字符串`);
      else decisionRef = decisionRefField.value;
    }
    if (upperEdgePass === true) {
      if (zone !== null && zone !== M2_INTERVAL_ZONES.upperEdge) {
        addError(errors, 'invalid-value', `${path}.upperEdgePass`, `${path}.upperEdgePass=true 仅允许 zone=${JSON.stringify(M2_INTERVAL_ZONES.upperEdge)}（收到 zone=${JSON.stringify(zone)}）`);
      }
      if (!approvalValid(approvedBy, decisionRef)) {
        addError(errors, 'missing-field', `${path}.approvedBy`, `${path}.upperEdgePass=true 时必须显式记录 approvedBy 与 decisionRef（DECISIONS 准入记录）`);
      }
    }
    // Declared zone must match the zone derived from the measured coldDeck distributions.
    const dist = coldDeckSection ? coldDeckSection[metric] : null;
    if (dist && zone !== null) {
      const derivedZone = classifyZone(Math.max(dist.median, dist.p95), metric);
      if (zone !== derivedZone) {
        addError(
          errors,
          'interval-ruling-zone-mismatch',
          `${path}.zone`,
          `${path}.zone=${JSON.stringify(zone)} 与 coldDeck 实测分布推导区间 ${JSON.stringify(derivedZone)} 不一致（禁止自报与测量矛盾）`,
        );
      }
    }
    out[metric] = pickRulingEntry({ zone, upperEdgePass, approvedBy, decisionRef });
  }
  if (errors.length > before) return null;
  return out;
}

function deriveIntervalRuling(coldDeckSection) {
  const out = {};
  for (const metric of COLD_DECK_METRICS) {
    const dist = coldDeckSection[metric];
    if (!dist || !isNonNegativeFinite(dist.median) || !isNonNegativeFinite(dist.p95)) return null;
    out[metric] = { zone: classifyZone(Math.max(dist.median, dist.p95), metric), upperEdgePass: false };
  }
  return out;
}

// ---------------------------------------------------------------------------
// environment (formal M2 env manifest + arm environment conflict checks)
// ---------------------------------------------------------------------------

function validateEnvironment(environment, errors) {
  const before = errors.length;
  if (!isPlainObject(environment)) {
    addError(errors, 'invalid-type', 'environment', `environment 必须为正式环境清单对象（收到 ${describe(environment)}）`);
    return null;
  }
  checkForbiddenClaimKeys(environment, 'environment', errors);
  rejectUnderscoreKeys(environment, 'environment', errors);
  const rules = M2_FORMAL_ENV_RULES;

  const osField = requireField(environment, 'os', 'environment.os', errors);
  let osPlatform = null;
  if (osField) {
    if (!isPlainObject(osField.value)) {
      addError(errors, 'invalid-type', 'environment.os', 'environment.os 必须为对象');
    } else {
      const os = osField.value;
      rejectUnderscoreKeys(os, 'environment.os', errors);
      osPlatform = checkNonEmptyString(os, 'platform', 'environment.os.platform', errors);
      if (osPlatform !== null && osPlatform !== rules.osPlatform) {
        addError(errors, 'env-rule-mismatch', 'environment.os.platform', `environment.os.platform=${JSON.stringify(osPlatform)} 必须为 ${JSON.stringify(rules.osPlatform)}（远程 Linux 参考环境不用于正式门）`);
      }
      const archField = ownField(os, 'arch');
      if (archField.present && !isNonEmptyString(archField.value)) {
        addError(errors, 'invalid-type', 'environment.os.arch', 'environment.os.arch 必须为非空字符串');
      }
    }
  }

  const chromeField = requireField(environment, 'chrome', 'environment.chrome', errors);
  let chromeVersion = null;
  let chromeMajor = null;
  if (chromeField) {
    if (!isPlainObject(chromeField.value)) {
      addError(errors, 'invalid-type', 'environment.chrome', 'environment.chrome 必须为对象');
    } else {
      const chrome = chromeField.value;
      rejectUnderscoreKeys(chrome, 'environment.chrome', errors);
      chromeVersion = checkNonEmptyString(chrome, 'version', 'environment.chrome.version', errors);
      if (chromeVersion !== null) {
        if (!rules.chromeVersionPattern.test(chromeVersion)) {
          addError(errors, 'invalid-value', 'environment.chrome.version', `environment.chrome.version 必须为完整四段版本号（收到 ${JSON.stringify(chromeVersion)}）`);
        } else {
          chromeMajor = Number(chromeVersion.split('.')[0]);
          if (chromeMajor !== rules.chromeMajor) {
            addError(errors, 'env-rule-mismatch', 'environment.chrome.version', `environment.chrome.version 主版本=${chromeMajor} 必须为 ${rules.chromeMajor}（§2.4.2 正式环境固定，收到 ${JSON.stringify(chromeVersion)}）`);
          }
        }
      }
    }
  }

  const gpuField = requireField(environment, 'gpu', 'environment.gpu', errors);
  let gpuText = '';
  let gpuUnmaskedRenderer = null;
  if (gpuField) {
    if (!isPlainObject(gpuField.value)) {
      addError(errors, 'invalid-type', 'environment.gpu', 'environment.gpu 必须为对象');
    } else {
      const gpu = gpuField.value;
      rejectUnderscoreKeys(gpu, 'environment.gpu', errors);
      for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
        const f = ownField(gpu, key);
        if (!f.present) continue;
        if (!isNonEmptyString(f.value)) {
          addError(errors, 'invalid-type', `environment.gpu.${key}`, `environment.gpu.${key} 必须为非空字符串（收到 ${describe(f.value)}）`);
        }
      }
      const unmasked = ownField(gpu, 'unmaskedRenderer');
      const renderer = ownField(gpu, 'renderer');
      if ((!unmasked.present || !isNonEmptyString(unmasked.value)) && (!renderer.present || !isNonEmptyString(renderer.value))) {
        addError(errors, 'missing-field', 'environment.gpu', 'environment.gpu 至少需要非空 renderer 或 unmaskedRenderer 指纹');
      }
      for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
        const f = ownField(gpu, key);
        if (f.present && isNonEmptyString(f.value)) {
          gpuText += `${gpuText ? ' ' : ''}${f.value}`;
          if (key === 'unmaskedRenderer') gpuUnmaskedRenderer = f.value;
        }
      }
      if (gpuText.length > 0) {
        for (const needle of rules.gpuRequiredSubstrings) {
          if (!gpuText.includes(needle)) {
            addError(errors, 'env-rule-mismatch', 'environment.gpu', `environment.gpu 指纹须包含 ${JSON.stringify(needle)}（收到 ${JSON.stringify(gpuText)}）`);
          }
        }
        const gpuTextLower = gpuText.toLowerCase();
        for (const needle of rules.gpuForbiddenSubstrings) {
          if (gpuTextLower.includes(needle.toLowerCase())) {
            addError(errors, 'env-rule-mismatch', 'environment.gpu', `environment.gpu 指纹含参考环境标记 ${JSON.stringify(needle)}（SwiftShader/Linux 仅参考）`);
          }
        }
      }
    }
  }

  const gitField = requireField(environment, 'git', 'environment.git', errors);
  if (gitField) {
    if (!isPlainObject(gitField.value)) {
      addError(errors, 'invalid-type', 'environment.git', 'environment.git 必须为对象');
    } else {
      const git = gitField.value;
      rejectUnderscoreKeys(git, 'environment.git', errors);
      checkMatchedPattern(git, 'sha', 'environment.git.sha', rules.gitShaPattern, '40 位十六进制 git SHA', errors);
      for (const key of ['typoraBaselineSha', 'gameSha']) {
        if (hasOwn(git, key)) checkMatchedPattern(git, key, `environment.git.${key}`, rules.gitShaPattern, '40 位十六进制 git SHA', errors);
      }
    }
  }

  const bundlesField = requireField(environment, 'bundles', 'environment.bundles', errors);
  if (bundlesField) {
    if (!isPlainObject(bundlesField.value)) {
      addError(errors, 'invalid-type', 'environment.bundles', 'environment.bundles 必须为对象');
    } else {
      const bundles = bundlesField.value;
      rejectUnderscoreKeys(bundles, 'environment.bundles', errors);
      checkMatchedPattern(bundles, 'runtimeSha256', 'environment.bundles.runtimeSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors);
      checkMatchedPattern(bundles, 'compatSha256', 'environment.bundles.compatSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors);
    }
  }

  const wasmField = requireField(environment, 'wasm', 'environment.wasm', errors);
  if (wasmField) {
    if (!isPlainObject(wasmField.value)) {
      addError(errors, 'invalid-type', 'environment.wasm', 'environment.wasm 必须为对象');
    } else {
      const wasm = wasmField.value;
      rejectUnderscoreKeys(wasm, 'environment.wasm', errors);
      checkMatchedPattern(wasm, 'layoutKernelSha256', 'environment.wasm.layoutKernelSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors);
      checkMatchedPattern(wasm, 'fontSha256', 'environment.wasm.fontSha256', rules.sha256Pattern, '64 位十六进制 sha256', errors);
    }
  }

  if (errors.length > before) return null;
  return {
    raw: environment,
    identity: {
      osPlatform,
      chromeVersion,
      chromeMajor,
      gpuText,
      gpuUnmaskedRenderer,
      gpuRequiredSubstrings: rules.gpuRequiredSubstrings,
      gpuForbiddenSubstrings: rules.gpuForbiddenSubstrings,
    },
  };
}

function checkMatchedPattern(obj, key, path, pattern, label, errors) {
  const field = requireField(obj, key, path, errors);
  if (!field) return null;
  if (typeof field.value !== 'string') {
    addError(errors, 'invalid-type', path, `${path} 必须为字符串（收到 ${describe(field.value)}）`);
    return null;
  }
  if (!pattern.test(field.value)) {
    addError(errors, 'invalid-value', path, `${path} 必须为${label}（收到 ${JSON.stringify(field.value)}）`);
    return null;
  }
  return field.value;
}

function checkArmEnvironment(armEnv, path, envInfo, errors) {
  if (armEnv === undefined) return;
  const before = errors.length;
  if (!isPlainObject(armEnv)) {
    addError(errors, 'invalid-type', path, `${path} 必须为对象（收到 ${describe(armEnv)}）`);
    return;
  }
  if (!envInfo || !envInfo.identity) return;
  const identity = envInfo.identity;
  const platformField = ownField(armEnv, 'platform');
  if (platformField.present) {
    if (typeof platformField.value !== 'string' || platformField.value.length === 0) {
      addError(errors, 'invalid-type', `${path}.platform`, `${path}.platform 必须为非空字符串`);
    } else if (identity.osPlatform && platformField.value !== identity.osPlatform
      && !platformField.value.startsWith(`${identity.osPlatform}-`)) {
      addError(errors, 'environment-conflict', `${path}.platform`, `${path}.platform=${JSON.stringify(platformField.value)} 与正式 environment.os.platform=${JSON.stringify(identity.osPlatform)} 冲突（拒绝跨环境臂证据）`);
    }
  }
  const osField = ownField(armEnv, 'os');
  if (osField.present) {
    if (!isPlainObject(osField.value)) {
      addError(errors, 'invalid-type', `${path}.os`, `${path}.os 必须为对象`);
    } else {
      const osPlatform = ownField(osField.value, 'platform');
      if (osPlatform.present && typeof osPlatform.value === 'string' && osPlatform.value.length > 0
        && identity.osPlatform && osPlatform.value !== identity.osPlatform) {
        addError(errors, 'environment-conflict', `${path}.os.platform`, `${path}.os.platform=${JSON.stringify(osPlatform.value)} 与正式 environment.os.platform=${JSON.stringify(identity.osPlatform)} 冲突`);
      }
    }
  }
  const chromeVersionField = ownField(armEnv, 'chromeVersion');
  if (chromeVersionField.present && isNonEmptyString(chromeVersionField.value)
    && identity.chromeVersion && chromeVersionField.value !== identity.chromeVersion) {
    addError(errors, 'environment-conflict', `${path}.chromeVersion`, `${path}.chromeVersion=${JSON.stringify(chromeVersionField.value)} 与正式 environment.chrome.version=${JSON.stringify(identity.chromeVersion)} 冲突`);
  }
  const chromeField = ownField(armEnv, 'chrome');
  if (chromeField.present) {
    if (!isPlainObject(chromeField.value)) {
      addError(errors, 'invalid-type', `${path}.chrome`, `${path}.chrome 必须为对象`);
    } else {
      const versionField = ownField(chromeField.value, 'version');
      if (versionField.present) {
        if (typeof versionField.value !== 'string' || versionField.value.length === 0) {
          addError(errors, 'invalid-type', `${path}.chrome.version`, `${path}.chrome.version 必须为非空字符串`);
        } else if (identity.chromeVersion && versionField.value !== identity.chromeVersion) {
          addError(errors, 'environment-conflict', `${path}.chrome.version`, `${path}.chrome.version=${JSON.stringify(versionField.value)} 与正式 environment.chrome.version=${JSON.stringify(identity.chromeVersion)} 冲突`);
        }
      }
    }
  }
  const userAgentField = ownField(armEnv, 'userAgent');
  if (userAgentField.present && typeof userAgentField.value === 'string') {
    const match = userAgentField.value.match(/(?:Headless)?Chrome\/(\d+)\./i);
    if (match && identity.chromeMajor !== null && Number(match[1]) !== identity.chromeMajor) {
      addError(errors, 'environment-conflict', `${path}.userAgent`, `${path}.userAgent 声明的 Chrome 主版本 ${match[1]} 与正式 environment.chrome.version=${JSON.stringify(identity.chromeVersion)} 冲突`);
    }
  }
  const gpuField = ownField(armEnv, 'gpu');
  if (gpuField.present) {
    let armGpuText = '';
    let armUnmasked = null;
    if (typeof gpuField.value === 'string') {
      armGpuText = gpuField.value;
    } else if (isPlainObject(gpuField.value)) {
      const gpu = gpuField.value;
      for (const key of ['unmaskedRenderer', 'renderer', 'unmaskedVendor', 'vendor']) {
        const f = ownField(gpu, key);
        if (f.present && isNonEmptyString(f.value)) {
          armGpuText += `${armGpuText ? ' ' : ''}${f.value}`;
          if (key === 'unmaskedRenderer') armUnmasked = f.value;
        }
      }
    } else {
      addError(errors, 'invalid-type', `${path}.gpu`, `${path}.gpu 必须为字符串或对象`);
    }
    if (armGpuText.length > 0) {
      const lower = armGpuText.toLowerCase();
      for (const needle of identity.gpuForbiddenSubstrings) {
        if (lower.includes(needle.toLowerCase())) {
          addError(errors, 'environment-conflict', `${path}.gpu`, `${path}.gpu 含参考环境标记 ${JSON.stringify(needle)}，与正式 environment.gpu 冲突`);
        }
      }
      for (const needle of identity.gpuRequiredSubstrings) {
        if (!armGpuText.includes(needle)) {
          addError(errors, 'environment-conflict', `${path}.gpu`, `${path}.gpu 指纹缺少正式环境标记 ${JSON.stringify(needle)}（收到 ${JSON.stringify(armGpuText)}）`);
        }
      }
      if (armUnmasked !== null && identity.gpuUnmaskedRenderer !== null && armUnmasked !== identity.gpuUnmaskedRenderer) {
        addError(errors, 'environment-conflict', `${path}.gpu.unmaskedRenderer`, `${path}.gpu.unmaskedRenderer 与正式 environment.gpu.unmaskedRenderer 不一致`);
      }
    }
  }
  return errors.length === before;
}

// ---------------------------------------------------------------------------
// evidenceLayers / disclosure / tierCounts
// ---------------------------------------------------------------------------

function validateEvidenceLayers(layers, errors) {
  const before = errors.length;
  if (!isPlainObject(layers)) {
    addError(errors, 'invalid-type', 'evidenceLayers', `evidenceLayers 必须为对象（收到 ${describe(layers)}）`);
    return null;
  }
  checkKeys(layers, 'evidenceLayers', ['measured', 'estimatedOrInference', 'unverified'], errors);
  checkForbiddenClaimKeys(layers, 'evidenceLayers', errors);
  const out = {};
  for (const key of ['measured', 'estimatedOrInference', 'unverified']) {
    const field = requireField(layers, key, `evidenceLayers.${key}`, errors);
    if (!field) continue;
    const arr = checkStringArray(field.value, `evidenceLayers.${key}`, errors, { allowEmpty: key !== 'measured' });
    if (arr !== null) out[key] = arr;
  }
  if (errors.length > before) return null;
  return { measured: out.measured, estimatedOrInference: out.estimatedOrInference, unverified: out.unverified };
}

function validateTierCounts(value, path, errors) {
  const before = errors.length;
  if (!isPlainObject(value)) {
    addError(errors, 'invalid-type', path, `${path} 必须为对象（${TIER_COUNT_KEY_LIST.join('/')} 非负整数）`);
    return null;
  }
  checkKeys(value, path, TIER_COUNT_KEY_LIST, errors);
  const out = {};
  for (const key of TIER_COUNT_KEY_LIST) {
    const f = requireField(value, key, `${path}.${key}`, errors);
    if (!f) continue;
    if (typeof f.value !== 'number') {
      addError(errors, 'invalid-type', `${path}.${key}`, `${path}.${key} 必须为数值（收到 ${describe(f.value)}）`);
      continue;
    }
    if (!isNonNegativeSafeInteger(f.value)) {
      addError(errors, 'invalid-value', `${path}.${key}`, `${path}.${key} 必须为非负整数（收到 ${describe(f.value)}）`);
      continue;
    }
    out[key] = f.value;
  }
  if (errors.length > before) return null;
  return out;
}

function validateDisclosure(disclosure, errors) {
  const before = errors.length;
  if (!isPlainObject(disclosure)) {
    addError(errors, 'invalid-type', 'disclosure', `disclosure 必须为对象（收到 ${describe(disclosure)}）`);
    return null;
  }
  checkKeys(disclosure, 'disclosure', ['ignoreRects', 'regions', 'liveFields', 'tierCounts'], errors);
  const ignoreRects = checkBoolean(disclosure, 'ignoreRects', 'disclosure.ignoreRects', errors);
  if (ignoreRects === true) {
    addError(errors, 'disclosure-ignore-rects-forbidden', 'disclosure.ignoreRects', 'disclosure.ignoreRects 必须为 false（正式 M2 P0 零几何容差；禁止改写为 true）');
  }

  const regionsField = requireField(disclosure, 'regions', 'disclosure.regions', errors);
  const regionsOut = [];
  if (regionsField) {
    if (!Array.isArray(regionsField.value)) {
      addError(errors, 'invalid-type', 'disclosure.regions', 'disclosure.regions 必须为忽略区域声明数组');
    } else {
      const seen = new Set();
      const requiredKey = `${M2_FORMAL_REQUIRED_REGION.gameId}::${M2_FORMAL_REQUIRED_REGION.selector}`;
      let hasRequired = false;
      for (let i = 0; i < regionsField.value.length; i += 1) {
        const item = regionsField.value[i];
        const p = `disclosure.regions[${i}]`;
        if (!isPlainObject(item)) {
          addError(errors, 'invalid-type', p, `${p} 必须为对象`);
          continue;
        }
        checkKeys(item, p, ['gameId', 'selector', 'scope', 'label', 'reason'], errors);
        const gameId = checkNonEmptyString(item, 'gameId', `${p}.gameId`, errors);
        const selector = checkNonEmptyString(item, 'selector', `${p}.selector`, errors);
        const scope = checkNonEmptyString(item, 'scope', `${p}.scope`, errors);
        if (scope !== null && scope !== M2_FORMAL_REQUIRED_REGION.scope) {
          addError(errors, 'invalid-value', `${p}.scope`, `${p}.scope 必须等于 ${JSON.stringify(M2_FORMAL_REQUIRED_REGION.scope)}（收到 ${JSON.stringify(scope)}）`);
        }
        for (const opt of ['label', 'reason']) {
          const f = ownField(item, opt);
          if (f.present && !isNonEmptyString(f.value)) {
            addError(errors, 'invalid-type', `${p}.${opt}`, `${p}.${opt} 若提供必须为非空字符串`);
          }
        }
        if (gameId !== null && selector !== null) {
          const key = `${gameId}::${selector}`;
          if (seen.has(key)) {
            addError(errors, 'duplicate-value', p, `disclosure.regions 重复声明 ${key}`);
          } else if (key === requiredKey) {
            hasRequired = true;
          } else {
            addError(errors, 'disclosure-extra-region', p, `disclosure.regions 含未裁决的额外忽略区域 ${key}（仅允许 ${requiredKey}）`);
          }
          seen.add(key);
        }
        const entry = { gameId, selector, scope };
        if (hasOwn(item, 'label') && isNonEmptyString(item.label)) entry.label = item.label;
        if (hasOwn(item, 'reason') && isNonEmptyString(item.reason)) entry.reason = item.reason;
        regionsOut.push(entry);
      }
      if (!hasRequired) {
        addError(errors, 'disclosure-missing-region', 'disclosure.regions', `disclosure.regions 必须显式声明 ${requiredKey} child-subtree`);
      }
    }
  }

  const liveField = requireField(disclosure, 'liveFields', 'disclosure.liveFields', errors);
  const liveOut = [];
  if (liveField) {
    if (!Array.isArray(liveField.value)) {
      addError(errors, 'invalid-type', 'disclosure.liveFields', 'disclosure.liveFields 必须为 live 字段声明数组');
    } else {
      const requiredLiveKeys = M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => `${f.probe}.${f.field}`);
      const seen = new Set();
      const foundRequired = new Set();
      for (let i = 0; i < liveField.value.length; i += 1) {
        const item = liveField.value[i];
        const p = `disclosure.liveFields[${i}]`;
        if (!isPlainObject(item)) {
          addError(errors, 'invalid-type', p, `${p} 必须为对象`);
          continue;
        }
        checkKeys(item, p, ['probe', 'field'], errors);
        const probe = checkNonEmptyString(item, 'probe', `${p}.probe`, errors);
        const fieldName = checkNonEmptyString(item, 'field', `${p}.field`, errors);
        if (probe !== null && fieldName !== null) {
          const key = `${probe}.${fieldName}`;
          if (seen.has(key)) {
            addError(errors, 'duplicate-value', p, `disclosure.liveFields 重复声明 ${key}`);
          } else if (!requiredLiveKeys.includes(key)) {
            addError(errors, 'disclosure-extra-live-field', p, `disclosure.liveFields 含未裁决的额外忽略字段 ${key}`);
          } else {
            foundRequired.add(key);
          }
          seen.add(key);
        }
        liveOut.push({ probe, field: fieldName });
      }
      for (const key of requiredLiveKeys) {
        if (!foundRequired.has(key)) {
          addError(errors, 'disclosure-missing-live-field', 'disclosure.liveFields', `disclosure.liveFields 缺必需声明 ${key}`);
        }
      }
    }
  }

  let tierCounts = undefined;
  const tierField = ownField(disclosure, 'tierCounts');
  if (tierField.present) {
    tierCounts = validateTierCounts(tierField.value, 'disclosure.tierCounts', errors);
  }
  if (errors.length > before) return null;
  return { disclosure: { ignoreRects: false, regions: regionsOut, liveFields: liveOut }, tierCounts };
}

// ---------------------------------------------------------------------------
// pageErrors (M349 builder result or canonical 9-game section)
// ---------------------------------------------------------------------------

const PAGE_ERROR_PER_GAME_FIELDS = Object.freeze([
  'pageErrors',
  'nonFavicon404',
  'unhandledRejections',
  'whiteScreens',
  'crashes',
]);

const PAGE_ERROR_TOTAL_FIELDS = Object.freeze([
  Object.freeze(['pageErrorsTotal', 'pageErrors']),
  Object.freeze(['nonFavicon404Total', 'nonFavicon404']),
  Object.freeze(['unhandledRejectionsTotal', 'unhandledRejections']),
  Object.freeze(['whiteScreenCount', 'whiteScreens']),
  Object.freeze(['crashCount', 'crashes']),
]);

function validatePageErrors(input, errors) {
  const before = errors.length;
  if (!isPlainObject(input)) {
    addError(errors, 'invalid-type', 'pageErrors', `pageErrors 必须为 M349 构建结果或正式 pageErrors 节对象（收到 ${describe(input)}）`);
    return null;
  }
  let rawSection = input;
  const isEnvelope = hasOwn(input, 'section') || hasOwn(input, 'ok') || hasOwn(input, 'errors') || hasOwn(input, 'warnings');
  if (isEnvelope) {
    checkKeys(input, 'pageErrors', ['schemaVersion', 'ok', 'section', 'errors', 'warnings'], errors);
    const okField = requireField(input, 'ok', 'pageErrors.ok', errors);
    if (okField) {
      if (typeof okField.value !== 'boolean') addError(errors, 'invalid-type', 'pageErrors.ok', 'pageErrors.ok 必须为布尔值');
      else if (okField.value !== true) addError(errors, 'page-errors-builder-not-ok', 'pageErrors.ok', 'M349 pageErrors 构建结果 ok=false，拒绝装配');
    }
    const errorsField = ownField(input, 'errors');
    if (errorsField.present) {
      if (!Array.isArray(errorsField.value)) addError(errors, 'invalid-type', 'pageErrors.errors', 'pageErrors.errors 必须为数组');
      else if (errorsField.value.length > 0) addError(errors, 'page-errors-builder-errors', 'pageErrors.errors', `pageErrors 构建结果携带 ${errorsField.value.length} 项错误，拒绝装配`);
    }
    const warningsField = ownField(input, 'warnings');
    if (warningsField.present) {
      if (!Array.isArray(warningsField.value) || warningsField.value.some((w) => typeof w !== 'string')) {
        addError(errors, 'invalid-type', 'pageErrors.warnings', 'pageErrors.warnings 必须为字符串数组');
      }
    }
    const svField = ownField(input, 'schemaVersion');
    if (svField.present && typeof svField.value !== 'string') {
      addError(errors, 'invalid-type', 'pageErrors.schemaVersion', 'pageErrors.schemaVersion 若提供必须为字符串');
    }
    const sectionField = requireField(input, 'section', 'pageErrors.section', errors);
    if (!sectionField) return null;
    if (!isPlainObject(sectionField.value)) {
      addError(errors, 'invalid-type', 'pageErrors.section', 'pageErrors.section 必须为正式 pageErrors 节对象');
      return null;
    }
    rawSection = sectionField.value;
  } else {
    rejectUnderscoreKeys(input, 'pageErrors', errors);
  }
  const basePath = isEnvelope ? 'pageErrors.section' : 'pageErrors';
  checkKeys(rawSection, basePath, [
    'perGame',
    'pageErrorsTotal',
    'nonFavicon404Total',
    'unhandledRejectionsTotal',
    'whiteScreenCount',
    'crashCount',
    'missingGames',
    'allZero',
    'missingReasons',
  ], errors);

  const perGameField = requireField(rawSection, 'perGame', `${basePath}.perGame`, errors);
  const perGameOut = [];
  const byGame = new Map();
  if (perGameField) {
    if (!Array.isArray(perGameField.value)) {
      addError(errors, 'invalid-type', `${basePath}.perGame`, `${basePath}.perGame 必须为九款游戏巡检条目数组`);
    } else {
      for (let i = 0; i < perGameField.value.length; i += 1) {
        const entry = perGameField.value[i];
        const p = `${basePath}.perGame[${i}]`;
        if (!isPlainObject(entry)) {
          addError(errors, 'invalid-type', p, `${p} 必须为对象`);
          continue;
        }
        checkKeys(entry, p, ['gameId', 'measured', ...PAGE_ERROR_PER_GAME_FIELDS], errors);
        const gameId = checkNonEmptyString(entry, 'gameId', `${p}.gameId`, errors);
        if (gameId !== null) {
          if (!M2_GAME_SET.has(gameId)) {
            addError(errors, 'invalid-value', `${p}.gameId`, `${p}.gameId 必须是 M2 九款受检游戏之一（收到 ${JSON.stringify(gameId)}）`);
          } else if (byGame.has(gameId)) {
            addError(errors, 'duplicate-value', `${p}.gameId`, `pageErrors.perGame 重复登记游戏 ${JSON.stringify(gameId)}`);
          }
        }
        const measured = checkBoolean(entry, 'measured', `${p}.measured`, errors);
        const counts = {};
        for (const key of PAGE_ERROR_PER_GAME_FIELDS) {
          const v = checkNonNegInteger(entry, key, `${p}.${key}`, errors);
          if (v !== null) counts[key] = v;
        }
        if (gameId !== null && measured !== null && M2_GAME_SET.has(gameId)) {
          const outEntry = { gameId, measured, ...counts };
          byGame.set(gameId, outEntry);
          perGameOut.push(outEntry);
          if (measured !== true) {
            addError(errors, 'page-errors-missing-data', `${p}.measured`, `游戏 ${gameId} measured=false（unknown 缺失数据不得装入正式 bundle；missing 不判绿）`);
          }
        }
      }
      for (const gameId of M2_FORMAL_GAMES) {
        if (!byGame.has(gameId)) {
          addError(errors, 'page-errors-missing-game', `${basePath}.perGame`, `pageErrors.perGame 缺少游戏 ${JSON.stringify(gameId)} 的巡检记录（只收 M2 九款游戏全集；缺一拒绝）`);
        }
      }
    }
  }

  const totals = {};
  for (const [totalKey, perKey] of PAGE_ERROR_TOTAL_FIELDS) {
    const v = checkNonNegInteger(rawSection, totalKey, `${basePath}.${totalKey}`, errors);
    if (v === null) continue;
    totals[totalKey] = v;
    if (byGame.size === M2_FORMAL_GAMES.length) {
      let sum = 0;
      let overflow = false;
      for (const entry of perGameOut) {
        const next = sum + entry[perKey];
        if (!Number.isSafeInteger(next)) overflow = true;
        sum = Number.isSafeInteger(next) ? next : 0;
      }
      if (overflow || v !== sum) {
        addError(errors, 'page-errors-total-mismatch', `${basePath}.${totalKey}`, `${basePath}.${totalKey}=${v} 与 perGame 逐项合计 ${sum} 不一致（禁止篡改汇总门值）`);
      }
    }
  }

  const missingField = requireField(rawSection, 'missingGames', `${basePath}.missingGames`, errors);
  let missingGames = [];
  if (missingField) {
    if (!Array.isArray(missingField.value)) {
      addError(errors, 'invalid-type', `${basePath}.missingGames`, `${basePath}.missingGames 必须为游戏 ID 字符串数组（无缺失时为 []）`);
    } else {
      const seen = new Set();
      for (let i = 0; i < missingField.value.length; i += 1) {
        const g = missingField.value[i];
        const p = `${basePath}.missingGames[${i}]`;
        if (!isNonEmptyString(g) || !M2_GAME_SET.has(g)) {
          addError(errors, 'invalid-value', p, `${p} 必须是 M2 九款受检游戏之一（收到 ${describe(g)}）`);
          continue;
        }
        if (seen.has(g)) addError(errors, 'duplicate-value', p, `pageErrors.missingGames 重复登记 ${g}`);
        seen.add(g);
        missingGames.push(g);
      }
      const declaredMissing = new Set(missingGames);
      const actualMissing = new Set(perGameOut.filter((entry) => entry.measured === false).map((entry) => entry.gameId));
      for (const g of declaredMissing) {
        if (!actualMissing.has(g)) {
          addError(errors, 'page-errors-missing-mismatch', `${basePath}.missingGames`, `missingGames 宣称 ${g} 缺失但 perGame.measured 非 false`);
        }
      }
      for (const g of actualMissing) {
        if (!declaredMissing.has(g)) {
          addError(errors, 'page-errors-missing-mismatch', `${basePath}.missingGames`, `游戏 ${g} measured=false 未登记在 missingGames`);
        }
      }
      if (missingGames.length > 0) {
        addError(errors, 'page-errors-missing-data', `${basePath}.missingGames`, `pageErrors.missingGames 非空（${missingGames.join(', ')}）；缺失数据不得装入正式 bundle`);
      }
    }
  }

  const allZeroField = ownField(rawSection, 'allZero');
  if (allZeroField.present) {
    if (typeof allZeroField.value !== 'boolean') {
      addError(errors, 'invalid-type', `${basePath}.allZero`, 'allZero 必须为布尔值');
    } else {
      const expectedAllZero = perGameOut.length === M2_FORMAL_GAMES.length
        && perGameOut.every((entry) => entry.measured === true
          && PAGE_ERROR_PER_GAME_FIELDS.every((key) => entry[key] === 0));
      if (allZeroField.value !== expectedAllZero) {
        addError(errors, 'page-errors-allzero-mismatch', `${basePath}.allZero`, `allZero=${allZeroField.value} 与 perGame 逐项实测 ${expectedAllZero} 不一致（禁止篡改全零门值）`);
      }
    }
  }
  const missingReasonsField = ownField(rawSection, 'missingReasons');
  if (missingReasonsField.present) {
    if (!isPlainObject(missingReasonsField.value)) {
      addError(errors, 'invalid-type', `${basePath}.missingReasons`, 'missingReasons 必须为对象');
    } else {
      const keys = Object.keys(missingReasonsField.value).sort();
      const expected = [...missingGames].sort();
      if (canonicalStringify(keys) !== canonicalStringify(expected)) {
        addError(errors, 'page-errors-missing-mismatch', `${basePath}.missingReasons`, 'missingReasons 键集必须与 missingGames 一致');
      }
      for (const key of keys) {
        const arr = missingReasonsField.value[key];
        if (!Array.isArray(arr) || arr.some((r) => typeof r !== 'string' || r.length === 0)) {
          addError(errors, 'invalid-type', `${basePath}.missingReasons.${key}`, `${basePath}.missingReasons.${key} 必须为非空字符串数组`);
        }
      }
    }
  }

  if (errors.length > before) return null;
  const section = {
    perGame: perGameOut,
    pageErrorsTotal: totals.pageErrorsTotal,
    nonFavicon404Total: totals.nonFavicon404Total,
    unhandledRejectionsTotal: totals.unhandledRejectionsTotal,
    whiteScreenCount: totals.whiteScreenCount,
    crashCount: totals.crashCount,
    missingGames,
  };
  if (allZeroField.present) section.allZero = allZeroField.value;
  if (missingReasonsField.present) section.missingReasons = missingReasonsField.value;
  return { section, byGame, gameSet: new Set(byGame.keys()) };
}

// ---------------------------------------------------------------------------
// p0 (canonical formal section or M343 report)
// ---------------------------------------------------------------------------

function validateP0Games(games, path, errors) {
  if (!Array.isArray(games)) {
    addError(errors, 'invalid-type', path, `${path} 必须为游戏 ID 字符串数组（收到 ${describe(games)}）`);
    return null;
  }
  if (games.length === 0) {
    addError(errors, 'invalid-value', path, `${path} 不能为空数组`);
    return null;
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < games.length; i += 1) {
    const g = games[i];
    const p = `${path}[${i}]`;
    if (!isNonEmptyString(g)) {
      addError(errors, 'invalid-type', p, `${p} 必须为非空字符串（收到 ${describe(g)}）`);
      continue;
    }
    if (!M2_GAME_SET.has(g)) {
      addError(errors, 'invalid-value', p, `${p} 必须是 M2 九款受检游戏之一（收到 ${JSON.stringify(g)}）`);
      continue;
    }
    if (seen.has(g)) {
      addError(errors, 'duplicate-value', p, `${path} 重复登记游戏 ${JSON.stringify(g)}`);
      continue;
    }
    seen.add(g);
    out.push(g);
  }
  for (const req of M2_FORMAL_PREFERRED_GAMES) {
    if (!seen.has(req)) {
      addError(errors, 'missing-field', path, `${path} 必须包含 M2 首选游戏 ${JSON.stringify(req)}（docs/06 §8 M2 Go 硬门）`);
    }
  }
  return out;
}

function validateP0Section(raw, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'p0', `p0 必须为正式 p0 节对象（收到 ${describe(raw)}）`);
    return null;
  }
  checkKeys(raw, 'p0', ['games', 'snapshot', 'events'], errors);
  const gamesField = requireField(raw, 'games', 'p0.games', errors);
  const games = gamesField ? validateP0Games(gamesField.value, 'p0.games', errors) : null;
  const snapField = requireField(raw, 'snapshot', 'p0.snapshot', errors);
  let snapshot = null;
  if (snapField) {
    if (!isPlainObject(snapField.value)) {
      addError(errors, 'invalid-type', 'p0.snapshot', 'p0.snapshot 必须为对象');
    } else {
      const s = snapField.value;
      checkKeys(s, 'p0.snapshot', ['ignoreRects', 'compared', 'passed', 'onlyReference', 'onlyAdapted', 'truncated'], errors);
      const ignoreRects = checkBoolean(s, 'ignoreRects', 'p0.snapshot.ignoreRects', errors);
      if (ignoreRects === true) {
        addError(errors, 'p0-ignore-rects-conflict', 'p0.snapshot.ignoreRects', 'p0.snapshot.ignoreRects 必须为 false（正式 M2 P0 零几何容差；禁止改写为 true）');
      }
      const compared = checkNonNegInteger(s, 'compared', 'p0.snapshot.compared', errors);
      if (compared === 0) addError(errors, 'invalid-value', 'p0.snapshot.compared', 'p0.snapshot.compared 必须 > 0（0 对比不得判绿）');
      const passed = checkNonNegInteger(s, 'passed', 'p0.snapshot.passed', errors);
      if (compared !== null && passed !== null && passed > compared) {
        addError(errors, 'invalid-value', 'p0.snapshot.passed', `p0.snapshot.passed=${passed} 不能大于 compared=${compared}`);
      }
      const onlyReference = checkNonNegInteger(s, 'onlyReference', 'p0.snapshot.onlyReference', errors);
      const onlyAdapted = checkNonNegInteger(s, 'onlyAdapted', 'p0.snapshot.onlyAdapted', errors);
      const truncated = checkNonNegInteger(s, 'truncated', 'p0.snapshot.truncated', errors);
      snapshot = { ignoreRects: false, compared, passed, onlyReference, onlyAdapted, truncated };
    }
  }
  const eventsField = requireField(raw, 'events', 'p0.events', errors);
  let events = null;
  if (eventsField) {
    if (!isPlainObject(eventsField.value)) {
      addError(errors, 'invalid-type', 'p0.events', 'p0.events 必须为对象');
    } else {
      const e = eventsField.value;
      checkKeys(e, 'p0.events', ['compared', 'passed', 'truncated'], errors);
      const compared = checkNonNegInteger(e, 'compared', 'p0.events.compared', errors);
      if (compared === 0) addError(errors, 'invalid-value', 'p0.events.compared', 'p0.events.compared 必须 > 0（0 对比不得判绿）');
      const passed = checkNonNegInteger(e, 'passed', 'p0.events.passed', errors);
      if (compared !== null && passed !== null && passed > compared) {
        addError(errors, 'invalid-value', 'p0.events.passed', `p0.events.passed=${passed} 不能大于 compared=${compared}`);
      }
      const truncated = checkNonNegInteger(e, 'truncated', 'p0.events.truncated', errors);
      events = { compared, passed, truncated };
    }
  }
  if (errors.length > before) return null;
  return { games, snapshot, events };
}

function validateP0ArmReport(raw, ctx, errors) {
  const before = errors.length;
  for (const key of Object.keys(raw)) {
    if (key.includes('_')) addError(errors, 'snake-case-alias', joinPath('p0', key), `p0.${key} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
  }
  if (ownField(raw, 'environment').present) {
    checkArmEnvironment(raw.environment, 'p0.environment', ctx.envInfo, errors);
  }
  const svField = ownField(raw, 'schemaVersion');
  if (!svField.present || svField.value !== M2_OPTIN_P0_SCHEMA_VERSION) {
    addError(errors, 'p0-schema-unsupported', 'p0.schemaVersion', `p0 报告 schemaVersion 必须为 ${JSON.stringify(M2_OPTIN_P0_SCHEMA_VERSION)}（收到 ${describe(svField.value)}）`);
    return null;
  }
  const projField = requireField(raw, 'p0Projection', 'p0.p0Projection', errors);
  if (!projField) return null;
  if (!isPlainObject(projField.value)) {
    addError(errors, 'invalid-type', 'p0.p0Projection', 'p0.p0Projection 必须为对象');
    return null;
  }
  const proj = projField.value;
  rejectUnderscoreKeys(proj, 'p0.p0Projection', errors);
  const formalField = ownField(proj, 'formalSchemaCompliant');
  const isFormal = formalField.present && formalField.value === true;
  if (!isFormal) {
    addError(
      errors,
      'p0-projection-not-formal',
      'p0.p0Projection.formalSchemaCompliant',
      'M343 p0Projection 必须显式 formalSchemaCompliant=true 才可映射为正式 p0 节（当前局部投影 formalSchemaCompliant=false：onlyReference/onlyAdapted 未测量，不得冒充 0）',
    );
    const snapProbe = ownField(proj, 'snapshot');
    if (snapProbe.present && isPlainObject(snapProbe.value)) {
      const s = snapProbe.value;
      if (!hasOwn(s, 'onlyReference') || s.onlyReference === null || hasOwn(s, 'onlyReferenceMeasured') && s.onlyReferenceMeasured === false) {
        addError(errors, 'p0-only-reference-unmeasured', 'p0.p0Projection.snapshot.onlyReference', 'p0.snapshot.onlyReference 未测量（null/measured=false），禁止填入默认 0');
      }
      if (!hasOwn(s, 'onlyAdapted') || s.onlyAdapted === null || hasOwn(s, 'onlyAdaptedMeasured') && s.onlyAdaptedMeasured === false) {
        addError(errors, 'p0-only-reference-unmeasured', 'p0.p0Projection.snapshot.onlyAdapted', 'p0.snapshot.onlyAdapted 未测量（null/measured=false），禁止填入默认 0');
      }
    }
    return null;
  }

  const okField = ownField(raw, 'ok');
  if (!okField.present || typeof okField.value !== 'boolean') {
    addError(errors, 'invalid-type', 'p0.ok', 'p0.ok 必须为布尔值');
  } else if (okField.value !== true) {
    addError(errors, 'p0-arm-not-ok', 'p0.ok', `M343 P0 臂报告 ok=${okField.value}（红项/未闭合），拒绝装配为正式 P0 证据`);
  }

  const projGamesField = ownField(proj, 'games');
  let games = null;
  if (!projGamesField.present) {
    addError(errors, 'missing-field', 'p0.p0Projection.games', '缺少必需字段 p0.p0Projection.games');
  } else {
    games = validateP0Games(projGamesField.value, 'p0.p0Projection.games', errors);
  }
  const reportGamesField = ownField(raw, 'games');
  if (reportGamesField.present && projGamesField.present) {
    if (!Array.isArray(reportGamesField.value)) {
      addError(errors, 'invalid-type', 'p0.games', 'p0.games 必须为游戏 ID 数组');
    } else if (canonicalStringify(reportGamesField.value) !== canonicalStringify(projGamesField.value)) {
      addError(errors, 'cross-arm-game-set-mismatch', 'p0.games', 'p0.games 与 p0.p0Projection.games 游戏集不一致（跨臂游戏集必须一致）');
    }
  }

  const snapshot = (() => {
    const snapField = requireField(proj, 'snapshot', 'p0.p0Projection.snapshot', errors);
    if (!snapField) return null;
    if (!isPlainObject(snapField.value)) {
      addError(errors, 'invalid-type', 'p0.p0Projection.snapshot', 'p0.p0Projection.snapshot 必须为对象');
      return null;
    }
    const s = snapField.value;
    rejectUnderscoreKeys(s, 'p0.p0Projection.snapshot', errors);
    const ignoreRects = ownField(s, 'ignoreRects');
    if (!ignoreRects.present || typeof ignoreRects.value !== 'boolean') {
      addError(errors, 'invalid-type', 'p0.p0Projection.snapshot.ignoreRects', 'p0.p0Projection.snapshot.ignoreRects 必须为布尔值');
    } else if (ignoreRects.value !== false) {
      addError(errors, 'p0-ignore-rects-conflict', 'p0.p0Projection.snapshot.ignoreRects', 'p0.snapshot.ignoreRects 必须为 false（正式 M2 P0 零几何容差）');
    }
    const compared = checkNonNegInteger(s, 'compared', 'p0.p0Projection.snapshot.compared', errors);
    const passed = checkNonNegInteger(s, 'passed', 'p0.p0Projection.snapshot.passed', errors);
    const truncated = checkNonNegInteger(s, 'truncated', 'p0.p0Projection.snapshot.truncated', errors);
    if (compared === 0) addError(errors, 'invalid-value', 'p0.p0Projection.snapshot.compared', 'compared 必须 > 0');
    if (compared !== null && passed !== null && passed > compared) addError(errors, 'invalid-value', 'p0.p0Projection.snapshot.passed', `passed=${passed} 不能大于 compared=${compared}`);
    const onlyRefField = ownField(s, 'onlyReference');
    const onlyAdaptedField = ownField(s, 'onlyAdapted');
    let onlyReference = null;
    let onlyAdapted = null;
    if (!onlyRefField.present || onlyRefField.value === null) {
      addError(errors, 'p0-only-reference-unmeasured', 'p0.p0Projection.snapshot.onlyReference', 'p0.snapshot.onlyReference 未测量（null），禁止填入默认 0');
    } else if (!isNonNegativeSafeInteger(onlyRefField.value)) {
      addError(errors, 'invalid-value', 'p0.p0Projection.snapshot.onlyReference', 'p0.snapshot.onlyReference 必须为非负整数');
    } else onlyReference = onlyRefField.value;
    if (!onlyAdaptedField.present || onlyAdaptedField.value === null) {
      addError(errors, 'p0-only-reference-unmeasured', 'p0.p0Projection.snapshot.onlyAdapted', 'p0.snapshot.onlyAdapted 未测量（null），禁止填入默认 0');
    } else if (!isNonNegativeSafeInteger(onlyAdaptedField.value)) {
      addError(errors, 'invalid-value', 'p0.p0Projection.snapshot.onlyAdapted', 'p0.snapshot.onlyAdapted 必须为非负整数');
    } else onlyAdapted = onlyAdaptedField.value;
    for (const measuredKey of ['onlyReferenceMeasured', 'onlyAdaptedMeasured']) {
      const f = ownField(s, measuredKey);
      if (f.present && f.value === false) {
        addError(errors, 'p0-only-reference-unmeasured', `p0.p0Projection.snapshot.${measuredKey}`, `p0.snapshot.${measuredKey}=false：onlyReference/onlyAdapted 未测量，不得装入正式 P0 节`);
      }
    }
    if (games !== null && compared !== null && compared !== games.length) {
      addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.snapshot.compared', `p0Projection.snapshot.compared=${compared} 与 games.length=${games.length} 不一致`);
    }
    if (compared !== null && passed !== null && passed !== compared) {
      addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.snapshot.passed', `p0 报告 ok=true 但 snapshot.passed=${passed} !== compared=${compared}`);
    }
    return { ignoreRects: false, compared, passed, onlyReference, onlyAdapted, truncated };
  })();

  const events = (() => {
    const evField = requireField(proj, 'events', 'p0.p0Projection.events', errors);
    if (!evField) return null;
    if (!isPlainObject(evField.value)) {
      addError(errors, 'invalid-type', 'p0.p0Projection.events', 'p0.p0Projection.events 必须为对象');
      return null;
    }
    const e = evField.value;
    rejectUnderscoreKeys(e, 'p0.p0Projection.events', errors);
    const compared = checkNonNegInteger(e, 'compared', 'p0.p0Projection.events.compared', errors);
    const passed = checkNonNegInteger(e, 'passed', 'p0.p0Projection.events.passed', errors);
    const truncated = checkNonNegInteger(e, 'truncated', 'p0.p0Projection.events.truncated', errors);
    if (compared === 0) addError(errors, 'invalid-value', 'p0.p0Projection.events.compared', 'compared 必须 > 0');
    if (compared !== null && passed !== null && passed > compared) addError(errors, 'invalid-value', 'p0.p0Projection.events.passed', `passed=${passed} 不能大于 compared=${compared}`);
    if (games !== null && compared !== null && compared !== games.length) {
      addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.events.compared', `p0Projection.events.compared=${compared} 与 games.length=${games.length} 不一致`);
    }
    if (compared !== null && passed !== null && passed !== compared) {
      addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.events.passed', `p0 报告 ok=true 但 events.passed=${passed} !== compared=${compared}`);
    }
    return { compared, passed, truncated };
  })();

  // p0Projection pageErrors: game attribution must cover the run games and agree with the
  // formal 9-game pageErrors section for the shared games (same clean window).
  const projPeField = ownField(proj, 'pageErrors');
  if (!projPeField.present || !isPlainObject(projPeField.value)) {
    addError(errors, 'missing-field', 'p0.p0Projection.pageErrors', '缺少必需字段 p0.p0Projection.pageErrors（逐游戏 pageErrors 归因）');
  } else {
    const pe = projPeField.value;
    rejectUnderscoreKeys(pe, 'p0.p0Projection.pageErrors', errors);
    const pePerGame = ownField(pe, 'perGame');
    if (!pePerGame.present || !Array.isArray(pePerGame.value)) {
      addError(errors, 'invalid-type', 'p0.p0Projection.pageErrors.perGame', 'p0Projection.pageErrors.perGame 必须为数组');
    } else {
      let sum = 0;
      let sumOk = true;
      const seen = new Set();
      for (let i = 0; i < pePerGame.value.length; i += 1) {
        const entry = pePerGame.value[i];
        const p = `p0.p0Projection.pageErrors.perGame[${i}]`;
        if (!isPlainObject(entry)) {
          addError(errors, 'invalid-type', p, `${p} 必须为对象`);
          sumOk = false;
          continue;
        }
        rejectUnderscoreKeys(entry, p, errors);
        const gameId = checkNonEmptyString(entry, 'gameId', `${p}.gameId`, errors);
        if (gameId !== null) {
          if (seen.has(gameId)) addError(errors, 'duplicate-value', `${p}.gameId`, `重复登记游戏 ${gameId}`);
          seen.add(gameId);
          if (games !== null && !games.includes(gameId)) {
            addError(errors, 'cross-arm-game-set-mismatch', `${p}.gameId`, `p0Projection.pageErrors 含未在 p0.games 的游戏 ${gameId}`);
          }
        }
        const measured = checkBoolean(entry, 'measured', `${p}.measured`, errors);
        if (measured === false) addError(errors, 'p0-claim-mismatch', `${p}.measured`, `p0 报告 ok=true 但游戏 ${gameId} measured=false（未知数据不得判绿）`);
        const pageErrorsCount = checkNonNegInteger(entry, 'pageErrors', `${p}.pageErrors`, errors);
        for (const k of ['nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes']) {
          const f = ownField(entry, k);
          if (f.present && f.value !== null && !isNonNegativeSafeInteger(f.value)) {
            addError(errors, 'invalid-value', `${p}.${k}`, `${p}.${k} 若提供必须为 null 或非负整数`);
          }
        }
        if (pageErrorsCount === null) sumOk = false;
        else sum += pageErrorsCount;
        if (gameId !== null && pageErrorsCount !== null && ctx.pageErrorsInfo) {
          const formalEntry = ctx.pageErrorsInfo.byGame.get(gameId);
          if (formalEntry && formalEntry.pageErrors !== pageErrorsCount) {
            addError(
              errors,
              'cross-arm-page-errors-mismatch',
              `${p}.pageErrors`,
              `${p}.pageErrors=${pageErrorsCount} 与正式 pageErrors 节同游戏 pageErrors=${formalEntry.pageErrors} 不一致（同一干净窗跨臂矛盾）`,
            );
          }
        }
      }
      if (games !== null) {
        for (const g of games) {
          if (!seen.has(g)) addError(errors, 'cross-arm-game-set-mismatch', 'p0.p0Projection.pageErrors.perGame', `p0Projection.pageErrors.perGame 缺游戏 ${g}`);
        }
      }
      const totalField = ownField(pe, 'pageErrorsTotal');
      if (!totalField.present || !isNonNegativeSafeInteger(totalField.value)) {
        addError(errors, 'invalid-value', 'p0.p0Projection.pageErrors.pageErrorsTotal', 'p0Projection.pageErrors.pageErrorsTotal 必须为非负整数');
      } else if (sumOk && totalField.value !== sum) {
        addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.pageErrors.pageErrorsTotal', `pageErrorsTotal=${totalField.value} 与 perGame 合计 ${sum} 不一致`);
      } else if (totalField.value !== 0) {
        addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.pageErrors.pageErrorsTotal', `p0 报告 ok=true 但 pageErrorsTotal=${totalField.value} > 0`);
      }
    }
  }

  // report.ok=true cross-checks against stats / pageErrorSummary / bundleInjection / evidenceGateOk.
  const statsField = requireField(raw, 'stats', 'p0.stats', errors);
  if (statsField) {
    if (!isPlainObject(statsField.value)) {
      addError(errors, 'invalid-type', 'p0.stats', 'p0.stats 必须为对象');
    } else {
      const stats = statsField.value;
      if (games !== null && stats.games !== games.length) {
        addError(errors, 'p0-claim-mismatch', 'p0.stats.games', `p0.stats.games=${describe(stats.games)} 与 games.length=${games.length} 不一致`);
      }
      for (const key of ['allP0Passed', 'allPageErrorsZero', 'allOptInInstalled', 'allBehaviorPassed', 'allEventsMatched', 'allOptInMatched', 'allNativeDeterministic', 'allOptInDeterministic', 'bundleInjected']) {
        const f = ownField(stats, key);
        if (!f.present || f.value !== true) {
          addError(errors, 'p0-claim-mismatch', `p0.stats.${key}`, `p0 报告 ok=true 但 stats.${key}=${describe(f.present ? f.value : undefined)}（必须为 true）`);
        }
      }
      if (games !== null) {
        for (const key of ['p0PassedGames', 'pageErrorsZeroGames']) {
          if (stats[key] !== games.length) {
            addError(errors, 'p0-claim-mismatch', `p0.stats.${key}`, `p0.stats.${key}=${describe(stats[key])} 必须等于 games.length=${games.length}`);
          }
        }
      }
      for (const key of ['totalPageErrors', 'optInPageErrorsTotal']) {
        if (stats[key] !== 0) {
          addError(errors, 'p0-claim-mismatch', `p0.stats.${key}`, `p0 报告 ok=true 但 stats.${key}=${describe(stats[key])} 必须为 0`);
        }
      }
      const dupField = ownField(stats, 'duplicateTraceKeys');
      if (!dupField.present || !Array.isArray(dupField.value) || dupField.value.length > 0) {
        addError(errors, 'p0-claim-mismatch', 'p0.stats.duplicateTraceKeys', 'p0 报告 ok=true 但 duplicateTraceKeys 非空数组');
      }
    }
  }
  const peSummaryField = ownField(raw, 'pageErrorSummary');
  if (peSummaryField.present) {
    if (!isPlainObject(peSummaryField.value)) {
      addError(errors, 'invalid-type', 'p0.pageErrorSummary', 'p0.pageErrorSummary 必须为对象');
    } else {
      const sum = peSummaryField.value;
      if (sum.totalPageErrors !== 0) addError(errors, 'p0-claim-mismatch', 'p0.pageErrorSummary.totalPageErrors', 'p0 报告 ok=true 但 pageErrorSummary.totalPageErrors 非 0');
      if (sum.allZero !== true) addError(errors, 'p0-claim-mismatch', 'p0.pageErrorSummary.allZero', 'p0 报告 ok=true 但 pageErrorSummary.allZero 非 true');
      if (Array.isArray(sum.missingGames) && sum.missingGames.length > 0) addError(errors, 'p0-claim-mismatch', 'p0.pageErrorSummary.missingGames', 'p0 报告 ok=true 但 pageErrorSummary.missingGames 非空');
      const stats = isPlainObject(raw.stats) ? raw.stats : null;
      if (stats && isFiniteNumber(stats.totalPageErrors) && stats.totalPageErrors !== sum.totalPageErrors) {
        addError(errors, 'p0-claim-mismatch', 'p0.pageErrorSummary.totalPageErrors', 'pageErrorSummary.totalPageErrors 与 stats.totalPageErrors 不一致');
      }
    }
  }
  const evidenceGateOk = ownField(proj, 'evidenceGateOk');
  if (!evidenceGateOk.present || evidenceGateOk.value !== true) {
    addError(errors, 'p0-claim-mismatch', 'p0.p0Projection.evidenceGateOk', 'p0 报告 ok=true 但 p0Projection.evidenceGateOk 非 true');
  }
  if (ownField(raw, 'bundleInjectionOk').present && raw.bundleInjectionOk !== true) {
    addError(errors, 'p0-claim-mismatch', 'p0.bundleInjectionOk', 'p0 报告 ok=true 但 bundleInjectionOk 非 true');
  }
  if (ownField(raw, 'bundleInjection').present) {
    const bi = raw.bundleInjection;
    if (!isPlainObject(bi) || bi.status !== 'injected') {
      addError(errors, 'p0-claim-mismatch', 'p0.bundleInjection.status', `p0 报告 ok=true 但 bundleInjection.status=${describe(isPlainObject(bi) ? bi.status : bi)}（必须为 "injected"）`);
    }
  }

  if (errors.length > before) return null;
  return { games, snapshot, events };
}

function validateP0Input(raw, ctx, errors) {
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'p0', `p0 必须为正式 p0 节对象或 M343 P0 报告对象（收到 ${describe(raw)}）`);
    return null;
  }
  const isArm = hasOwn(raw, 'p0Projection') || hasOwn(raw, 'gameResults') || hasOwn(raw, 'stats') || hasOwn(raw, 'schemaVersion');
  if (isArm) return validateP0ArmReport(raw, ctx, errors);
  return validateP0Section(raw, errors);
}

// ---------------------------------------------------------------------------
// coldDeck (M344 report or canonical section)
// ---------------------------------------------------------------------------

function validateDistribution(value, path, errors, { allowSamples = true } = {}) {
  if (!isPlainObject(value)) {
    addError(errors, 'invalid-type', path, `${path} 必须为分布对象（median/p95，收到 ${describe(value)}）`);
    return null;
  }
  checkKeys(value, path, allowSamples ? ['median', 'p95', 'samples'] : ['median', 'p95'], errors);
  const median = checkNonNegNumber(value, 'median', `${path}.median`, errors);
  const p95 = checkNonNegNumber(value, 'p95', `${path}.p95`, errors);
  if (median !== null && p95 !== null && median > p95) {
    addError(errors, 'invalid-order', path, `${path} 分布乱序：median=${median} 不能大于 p95=${p95}`);
  }
  const out = { median, p95 };
  if (allowSamples) {
    const samplesField = ownField(value, 'samples');
    if (samplesField.present) {
      if (!Array.isArray(samplesField.value) || samplesField.value.length === 0) {
        addError(errors, 'invalid-value', `${path}.samples`, `${path}.samples 必须为非空数值数组`);
      } else {
        for (let i = 0; i < samplesField.value.length; i += 1) {
          if (!isNonNegativeFinite(samplesField.value[i])) {
            addError(errors, 'invalid-type', `${path}.samples[${i}]`, `${path}.samples[${i}] 必须为非负有限数值（收到 ${describe(samplesField.value[i])}）`);
            break;
          }
        }
        out.samples = samplesField.value.slice();
      }
    }
  }
  return out;
}

function validateColdDeckSection(raw, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'coldDeck', `coldDeck 必须为对象（收到 ${describe(raw)}）`);
    return null;
  }
  checkKeys(raw, 'coldDeck', ['frameMs', 'wallToSettled', 'syncMs', 'rowT', 'nativeDist'], errors);
  const frameField = requireField(raw, 'frameMs', 'coldDeck.frameMs', errors);
  const wallField = requireField(raw, 'wallToSettled', 'coldDeck.wallToSettled', errors);
  const frameMs = frameField ? validateDistribution(frameField.value, 'coldDeck.frameMs', errors) : null;
  const wallToSettled = wallField ? validateDistribution(wallField.value, 'coldDeck.wallToSettled', errors) : null;
  const syncMs = checkNonNegNumber(raw, 'syncMs', 'coldDeck.syncMs', errors);
  const rowT = checkNonNegNumber(raw, 'rowT', 'coldDeck.rowT', errors);
  let nativeDist = null;
  const nativeField = requireField(raw, 'nativeDist', 'coldDeck.nativeDist', errors);
  if (nativeField) {
    if (!isPlainObject(nativeField.value)) {
      addError(errors, 'invalid-type', 'coldDeck.nativeDist', 'coldDeck.nativeDist 必须为原生 Chrome 参考分布对象');
    } else {
      const nd = nativeField.value;
      checkKeys(nd, 'coldDeck.nativeDist', ['frameMs', 'wallToSettled', 'syncMs', 'rowT'], errors);
      const nFrameField = requireField(nd, 'frameMs', 'coldDeck.nativeDist.frameMs', errors);
      const nWallField = requireField(nd, 'wallToSettled', 'coldDeck.nativeDist.wallToSettled', errors);
      const nFrame = nFrameField ? validateDistribution(nFrameField.value, 'coldDeck.nativeDist.frameMs', errors, { allowSamples: false }) : null;
      const nWall = nWallField ? validateDistribution(nWallField.value, 'coldDeck.nativeDist.wallToSettled', errors, { allowSamples: false }) : null;
      nativeDist = { frameMs: nFrame, wallToSettled: nWall };
      for (const opt of ['syncMs', 'rowT']) {
        if (!hasOwn(nd, opt)) continue;
        const v = checkNonNegNumber(nd, opt, `coldDeck.nativeDist.${opt}`, errors);
        if (v !== null) nativeDist[opt] = v;
      }
    }
  }
  if (errors.length > before) return null;
  return { frameMs, wallToSettled, syncMs, rowT, nativeDist };
}

function isColdDeckArmReport(raw) {
  if (!isPlainObject(raw)) return false;
  return hasOwn(raw, 'schemaVersion') || hasOwn(raw, 'arms') || hasOwn(raw, 'pairs') || hasOwn(raw, 'abba')
    || hasOwn(raw, 'nativeCheck') || hasOwn(raw, 'outerMetaCheck') || hasOwn(raw, 'excludedSamples')
    || hasOwn(raw, 'excludedCount') || hasOwn(raw, 'keptSamples') || hasOwn(raw, 'totalRecordsInput')
    || hasOwn(raw, 'block') || hasOwn(raw, 'problems') || hasOwn(raw, 'accepted') || hasOwn(raw, 'ok');
}

const COLD_DECK_ARM_SUMMARY_KEYS = Object.freeze(['n', 'sampleIds', 'frameMs', 'wallToSettled', 'syncMs', 'rowT']);

function validateColdDeckArmSummary(arm, path, errors) {
  const before = errors.length;
  if (!isPlainObject(arm)) {
    addError(errors, 'invalid-type', path, `${path} 必须为对象（收到 ${describe(arm)}）`);
    return null;
  }
  checkKeys(arm, path, COLD_DECK_ARM_SUMMARY_KEYS, errors);
  const n = checkNonNegInteger(arm, 'n', `${path}.n`, errors);
  const sampleIds = checkStringArray(ownField(arm, 'sampleIds').value, `${path}.sampleIds`, errors);
  if (n !== null && sampleIds !== null && sampleIds.length !== n) {
    addError(errors, 'invalid-value', `${path}.sampleIds`, `${path}.sampleIds 长度 ${sampleIds.length} 必须等于 n=${n}`);
  }
  const out = { n, sampleIds };
  for (const metric of ['frameMs', 'wallToSettled', 'syncMs', 'rowT']) {
    const field = requireField(arm, metric, `${path}.${metric}`, errors);
    if (!field) continue;
    if (!isPlainObject(field.value)) {
      addError(errors, 'invalid-type', `${path}.${metric}`, `${path}.${metric} 必须为统计对象（n/median/p95/min/max/mean/worst）`);
      continue;
    }
    const m = field.value;
    checkKeys(m, `${path}.${metric}`, ['n', 'median', 'p95', 'min', 'max', 'mean', 'worst'], errors);
    const mN = checkNonNegInteger(m, 'n', `${path}.${metric}.n`, errors);
    if (n !== null && mN !== null && mN !== n) {
      addError(errors, 'invalid-value', `${path}.${metric}.n`, `${path}.${metric}.n=${mN} 必须等于 ${path}.n=${n}`);
    }
    const median = checkNonNegNumber(m, 'median', `${path}.${metric}.median`, errors);
    const p95 = checkNonNegNumber(m, 'p95', `${path}.${metric}.p95`, errors);
    if (median !== null && p95 !== null && median > p95) {
      addError(errors, 'invalid-order', `${path}.${metric}`, `${path}.${metric} 分布乱序：median=${median} 不能大于 p95=${p95}`);
    }
    for (const stat of ['min', 'max', 'mean']) {
      const v = checkNonNegNumber(m, stat, `${path}.${metric}.${stat}`, errors);
      if (v !== null && median !== null && p95 !== null) {
        if (stat === 'max' && v < p95) addError(errors, 'invalid-order', `${path}.${metric}.max`, `${path}.${metric}.max=${v} 不能小于 p95=${p95}`);
        if (stat === 'min' && v > median) addError(errors, 'invalid-order', `${path}.${metric}.min`, `${path}.${metric}.min=${v} 不能大于 median=${median}`);
      }
    }
    const worst = checkNonNegNumber(m, 'worst', `${path}.${metric}.worst`, errors);
    if (worst !== null && median !== null && p95 !== null && worst !== Math.max(median, p95)) {
      addError(errors, 'invalid-value', `${path}.${metric}.worst`, `${path}.${metric}.worst=${worst} 必须等于 max(median,p95)=${Math.max(median, p95)}`);
    }
    out[metric] = { median, p95, min: m.min, max: m.max, mean: m.mean, worst };
  }
  if (errors.length > before) return null;
  return out;
}

function validateColdDeckArmReport(raw, outerMetaStatus, outerMeta, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'coldDeck', `coldDeck 必须为对象（收到 ${describe(raw)}）`);
    return null;
  }
  checkKeys(raw, 'coldDeck', [
    'schemaVersion', 'block', 'generatedAt', 'maxLoadPct', 'totalRecordsInput', 'keptSamples',
    'excludedCount', 'excludedSamples', 'arms', 'pairs', 'abba', 'nativeCheck', 'intervalRuling',
    'outerMetaCheck', 'ok', 'accepted', 'problems',
  ], errors);
  const svField = ownField(raw, 'schemaVersion');
  if (!svField.present || svField.value !== M2_COLD_DECK_ARM_SCHEMA_VERSION) {
    addError(errors, 'cold-deck-schema-unsupported', 'coldDeck.schemaVersion', `coldDeck 臂报告 schemaVersion 必须为 ${JSON.stringify(M2_COLD_DECK_ARM_SCHEMA_VERSION)}（收到 ${describe(svField.value)}）`);
    return null;
  }
  const blockField = ownField(raw, 'block');
  if (!blockField.present || blockField.value !== 'cold-deck') {
    addError(errors, 'cold-deck-invalid', 'coldDeck.block', `coldDeck.block 必须为 "cold-deck"（收到 ${describe(blockField.value)}）`);
  }
  const totalInput = checkNonNegInteger(raw, 'totalRecordsInput', 'coldDeck.totalRecordsInput', errors);
  const keptSamples = checkNonNegInteger(raw, 'keptSamples', 'coldDeck.keptSamples', errors);
  const excludedCount = checkNonNegInteger(raw, 'excludedCount', 'coldDeck.excludedCount', errors);
  if (excludedCount !== null && excludedCount !== 0) {
    addError(errors, 'cold-deck-arm-incomplete', 'coldDeck.excludedCount', `coldDeck.excludedCount=${excludedCount}（正式臂不得剔除样本后组装，须如实全量）`);
  }
  const excludedField = requireField(raw, 'excludedSamples', 'coldDeck.excludedSamples', errors);
  if (excludedField) {
    if (!Array.isArray(excludedField.value)) {
      addError(errors, 'invalid-type', 'coldDeck.excludedSamples', 'coldDeck.excludedSamples 必须为数组');
    } else if (excludedField.value.length > 0) {
      addError(errors, 'cold-deck-arm-incomplete', 'coldDeck.excludedSamples', `coldDeck.excludedSamples 非空（${excludedField.value.length} 项）；正式臂不得剔除样本`);
    }
  }
  if (totalInput !== null && keptSamples !== null && keptSamples !== totalInput) {
    addError(errors, 'cold-deck-arm-incomplete', 'coldDeck.keptSamples', `coldDeck.keptSamples=${keptSamples} 必须等于 totalRecordsInput=${totalInput}（excludedCount=0）`);
  }

  const armsField = requireField(raw, 'arms', 'coldDeck.arms', errors);
  let auditArm = null;
  let nativeArm = null;
  if (armsField) {
    if (!isPlainObject(armsField.value)) {
      addError(errors, 'invalid-type', 'coldDeck.arms', 'coldDeck.arms 必须为对象（audit/native）');
    } else {
      const arms = armsField.value;
      checkKeys(arms, 'coldDeck.arms', ['audit', 'native'], errors);
      const aField = requireField(arms, 'audit', 'coldDeck.arms.audit', errors);
      const nField = requireField(arms, 'native', 'coldDeck.arms.native', errors);
      if (aField) auditArm = validateColdDeckArmSummary(aField.value, 'coldDeck.arms.audit', errors);
      if (nField) nativeArm = validateColdDeckArmSummary(nField.value, 'coldDeck.arms.native', errors);
    }
  }

  const abbaField = requireField(raw, 'abba', 'coldDeck.abba', errors);
  let abbaPairs = null;
  if (abbaField) {
    if (!isPlainObject(abbaField.value)) {
      addError(errors, 'invalid-type', 'coldDeck.abba', 'coldDeck.abba 必须为对象');
    } else {
      const abba = abbaField.value;
      checkKeys(abba, 'coldDeck.abba', ['ok', 'orderOk', 'pairs', 'actualOrder', 'expectedOrder', 'problems'], errors);
      if (checkBoolean(abba, 'ok', 'coldDeck.abba.ok', errors) !== true) {
        addError(errors, 'cold-deck-abba-invalid', 'coldDeck.abba.ok', 'coldDeck.abba.ok 必须为 true（ABBA 顺序/配对不完整证据拒绝）');
      }
      if (checkBoolean(abba, 'orderOk', 'coldDeck.abba.orderOk', errors) !== true) {
        addError(errors, 'cold-deck-abba-invalid', 'coldDeck.abba.orderOk', 'coldDeck.abba.orderOk 必须为 true（ABBA 顺序违规拒绝）');
      }
      abbaPairs = checkNonNegInteger(abba, 'pairs', 'coldDeck.abba.pairs', errors);
      const abbaProblems = checkStringArray(ownField(abba, 'problems').value, 'coldDeck.abba.problems', errors);
      if (abbaProblems !== null && abbaProblems.length > 0) {
        addError(errors, 'cold-deck-abba-invalid', 'coldDeck.abba.problems', 'coldDeck.abba.problems 非空（ABBA 校验失败）');
      }
      for (const orderKey of ['actualOrder', 'expectedOrder']) {
        const of = ownField(abba, orderKey);
        if (of.present) {
          if (!Array.isArray(of.value) || of.value.some((x) => x !== 'audit' && x !== 'native')) {
            addError(errors, 'invalid-type', `coldDeck.abba.${orderKey}`, `coldDeck.abba.${orderKey} 必须为 audit/native 数组`);
          } else if (keptSamples !== null && of.value.length !== keptSamples) {
            addError(errors, 'cold-deck-abba-invalid', `coldDeck.abba.${orderKey}`, `coldDeck.abba.${orderKey} 长度 ${of.value.length} 必须等于 keptSamples=${keptSamples}`);
          }
        }
      }
    }
  }

  const nativeField = requireField(raw, 'nativeCheck', 'coldDeck.nativeCheck', errors);
  if (nativeField) {
    if (!isPlainObject(nativeField.value)) {
      addError(errors, 'invalid-type', 'coldDeck.nativeCheck', 'coldDeck.nativeCheck 必须为对象');
    } else {
      const nc = nativeField.value;
      checkKeys(nc, 'coldDeck.nativeCheck', ['nNative', 'requiredNative', 'nPairs', 'ok'], errors);
      const nNative = checkNonNegInteger(nc, 'nNative', 'coldDeck.nativeCheck.nNative', errors);
      const requiredNative = checkNonNegInteger(nc, 'requiredNative', 'coldDeck.nativeCheck.requiredNative', errors);
      const nPairs = checkNonNegInteger(nc, 'nPairs', 'coldDeck.nativeCheck.nPairs', errors);
      const ok = checkBoolean(nc, 'ok', 'coldDeck.nativeCheck.ok', errors);
      if (ok !== true) addError(errors, 'cold-deck-native-insufficient', 'coldDeck.nativeCheck.ok', 'coldDeck.nativeCheck.ok 必须为 true（native 等样本配对不足拒绝）');
      if (abbaPairs !== null && nPairs !== null && nPairs !== abbaPairs) {
        addError(errors, 'cold-deck-abba-invalid', 'coldDeck.nativeCheck.nPairs', `nativeCheck.nPairs=${nPairs} 必须等于 abba.pairs=${abbaPairs}`);
      }
      if (nativeArm && nNative !== null && nativeArm.n !== null && nNative !== nativeArm.n) {
        addError(errors, 'cold-deck-abba-invalid', 'coldDeck.nativeCheck.nNative', `nativeCheck.nNative=${nNative} 必须等于 arms.native.n=${nativeArm.n}`);
      }
      if (requiredNative !== null && abbaPairs !== null) {
        const expectedRequired = Math.max(M2_COLD_DECK_NATIVE_MIN_SAMPLES, Math.ceil(abbaPairs / 2));
        if (requiredNative !== expectedRequired) {
          addError(errors, 'cold-deck-native-insufficient', 'coldDeck.nativeCheck.requiredNative', `nativeCheck.requiredNative=${requiredNative} 必须等于 max(${M2_COLD_DECK_NATIVE_MIN_SAMPLES}, ceil(nPairs/2))=${expectedRequired}`);
        }
      }
      if (nNative !== null && nNative < M2_COLD_DECK_NATIVE_MIN_SAMPLES) {
        addError(errors, 'cold-deck-native-insufficient', 'coldDeck.nativeCheck.nNative', `native 臂样本数 ${nNative} < ${M2_COLD_DECK_NATIVE_MIN_SAMPLES}（§4.4 不得单次/少样本）`);
      }
    }
  }
  if (auditArm) {
    if (auditArm.n !== null && auditArm.n < M2_COLD_DECK_MIN_SAMPLES_PER_ARM) {
      addError(errors, 'cold-deck-arm-incomplete', 'coldDeck.arms.audit.n', `audit 臂样本数 ${auditArm.n} < ${M2_COLD_DECK_MIN_SAMPLES_PER_ARM}`);
    }
    if (nativeArm && auditArm.n !== null && nativeArm.n !== null && auditArm.n !== nativeArm.n) {
      addError(errors, 'cold-deck-abba-invalid', 'coldDeck.arms.audit.n', `ABBA 配对要求 audit.n=${auditArm.n} 等于 native.n=${nativeArm.n}`);
    }
    if (abbaPairs !== null && auditArm.n !== null && abbaPairs !== auditArm.n) {
      addError(errors, 'cold-deck-abba-invalid', 'coldDeck.abba.pairs', `abba.pairs=${abbaPairs} 必须等于每臂样本数 ${auditArm.n}`);
    }
    if (keptSamples !== null && auditArm.n !== null && nativeArm && nativeArm.n !== null && auditArm.n + nativeArm.n !== keptSamples) {
      addError(errors, 'cold-deck-arm-incomplete', 'coldDeck.keptSamples', `keptSamples=${keptSamples} 必须等于 audit.n+native.n=${auditArm.n + nativeArm.n}`);
    }
  }

  // intervalRuling from the arm report: declared zones/stats/claims must match the measured
  // distributions and the locked M2_THRESHOLDS (tampered gate values are rejected).
  let mappedRuling = null;
  const rulingField = requireField(raw, 'intervalRuling', 'coldDeck.intervalRuling', errors);
  if (rulingField) {
    const ruling = rulingField.value;
    if (!isPlainObject(ruling)) {
      addError(errors, 'invalid-type', 'coldDeck.intervalRuling', 'coldDeck.intervalRuling 必须为对象');
    } else {
      checkKeys(ruling, 'coldDeck.intervalRuling', ['thresholds', 'clampedThresholdKeys', 'frameMs', 'wallToSettled', 'accepted', 'problems'], errors);
      if (ownField(ruling, 'thresholds').present) {
        const th = ruling.thresholds;
        if (!isPlainObject(th)) {
          addError(errors, 'invalid-type', 'coldDeck.intervalRuling.thresholds', 'intervalRuling.thresholds 必须为对象');
        } else {
          for (const metric of COLD_DECK_METRICS) {
            const mf = ownField(th, metric);
            if (!mf.present || !isPlainObject(mf.value)
              || mf.value.target !== M2_THRESHOLDS[metric].target || mf.value.upper !== M2_THRESHOLDS[metric].upper) {
              addError(errors, 'interval-ruling-threshold-mismatch', `coldDeck.intervalRuling.thresholds.${metric}`, `intervalRuling.thresholds.${metric} 被篡改；必须等于锁定 M2_THRESHOLDS ${JSON.stringify(M2_THRESHOLDS[metric])}`);
            }
          }
        }
      }
      if (ownField(ruling, 'clampedThresholdKeys').present) {
        const ctk = ruling.clampedThresholdKeys;
        if (!Array.isArray(ctk) || ctk.some((x) => typeof x !== 'string')) {
          addError(errors, 'invalid-type', 'coldDeck.intervalRuling.clampedThresholdKeys', 'clampedThresholdKeys 必须为字符串数组');
        } else if (ctk.length > 0) {
          addError(errors, 'interval-ruling-threshold-mismatch', 'coldDeck.intervalRuling.clampedThresholdKeys', 'clampedThresholdKeys 非空：正式装配不得使用被夹紧/篡改的阈值');
        }
      }
      const rulingProblems = checkStringArray(ownField(ruling, 'problems').value, 'coldDeck.intervalRuling.problems', errors);
      const rulingAccepted = checkBoolean(ruling, 'accepted', 'coldDeck.intervalRuling.accepted', errors);
      const entries = {};
      for (const metric of COLD_DECK_METRICS) {
        const metricPath = `coldDeck.intervalRuling.${metric}`;
        const ef = requireField(ruling, metric, metricPath, errors);
        if (!ef) continue;
        if (!isPlainObject(ef.value)) {
          addError(errors, 'invalid-type', metricPath, `${metricPath} 必须为对象`);
          continue;
        }
        const e = ef.value;
        checkKeys(e, metricPath, ['zone', 'status', 'worst', 'median', 'p95', 'target', 'upper', 'upperEdgePass', 'approvedBy', 'decisionRef', 'accepted', 'reason'], errors);
        const zone = checkNonEmptyString(e, 'zone', `${metricPath}.zone`, errors);
        if (zone !== null && !VALID_ZONES.includes(zone)) {
          addError(errors, 'invalid-value', `${metricPath}.zone`, `${metricPath}.zone 非法（收到 ${describe(zone)}）`);
        }
        const worst = checkNonNegNumber(e, 'worst', `${metricPath}.worst`, errors);
        const median = checkNonNegNumber(e, 'median', `${metricPath}.median`, errors);
        const p95 = checkNonNegNumber(e, 'p95', `${metricPath}.p95`, errors);
        const target = checkNonNegNumber(e, 'target', `${metricPath}.target`, errors);
        const upper = checkNonNegNumber(e, 'upper', `${metricPath}.upper`, errors);
        const upperEdgePass = checkBoolean(e, 'upperEdgePass', `${metricPath}.upperEdgePass`, errors);
        const accepted = checkBoolean(e, 'accepted', `${metricPath}.accepted`, errors);
        checkNonEmptyString(e, 'status', `${metricPath}.status`, errors);
        const approvedByF = ownField(e, 'approvedBy');
        const decisionRefF = ownField(e, 'decisionRef');
        let approvedBy = null;
        let decisionRef = null;
        if (approvedByF.present && approvedByF.value !== null) {
          if (!isNonWhitespaceString(approvedByF.value)) addError(errors, 'invalid-type', `${metricPath}.approvedBy`, `${metricPath}.approvedBy 必须为非空字符串或 null`);
          else approvedBy = approvedByF.value;
        }
        if (decisionRefF.present && decisionRefF.value !== null) {
          if (!isNonWhitespaceString(decisionRefF.value)) addError(errors, 'invalid-type', `${metricPath}.decisionRef`, `${metricPath}.decisionRef 必须为非空字符串或 null`);
          else decisionRef = decisionRefF.value;
        }

        const auditMetric = auditArm ? auditArm[metric] : null;
        if (auditMetric && isNonNegativeFinite(auditMetric.median) && isNonNegativeFinite(auditMetric.p95)) {
          const expectedWorst = Math.max(auditMetric.median, auditMetric.p95);
          const expectedZone = classifyZone(expectedWorst, metric);
          if (median !== null && median !== auditMetric.median) {
            addError(errors, 'interval-ruling-stats-mismatch', `${metricPath}.median`, `${metricPath}.median=${median} 与 arms.audit.${metric}.median=${auditMetric.median} 不一致`);
          }
          if (p95 !== null && p95 !== auditMetric.p95) {
            addError(errors, 'interval-ruling-stats-mismatch', `${metricPath}.p95`, `${metricPath}.p95=${p95} 与 arms.audit.${metric}.p95=${auditMetric.p95} 不一致`);
          }
          if (worst !== null && worst !== expectedWorst) {
            addError(errors, 'interval-ruling-stats-mismatch', `${metricPath}.worst`, `${metricPath}.worst=${worst} 必须等于 max(median,p95)=${expectedWorst}`);
          }
          if (zone !== null && zone !== expectedZone) {
            addError(errors, 'interval-ruling-zone-mismatch', `${metricPath}.zone`, `${metricPath}.zone=${JSON.stringify(zone)} 与 coldDeck 实测分布推导区间 ${JSON.stringify(expectedZone)} 不一致（禁止自报与测量矛盾）`);
          }
          if (target !== null && target !== M2_THRESHOLDS[metric].target) {
            addError(errors, 'interval-ruling-threshold-mismatch', `${metricPath}.target`, `${metricPath}.target=${target} 必须等于锁定值 ${M2_THRESHOLDS[metric].target}`);
          }
          if (upper !== null && upper !== M2_THRESHOLDS[metric].upper) {
            addError(errors, 'interval-ruling-threshold-mismatch', `${metricPath}.upper`, `${metricPath}.upper=${upper} 必须等于锁定值 ${M2_THRESHOLDS[metric].upper}`);
          }
          const approvalOk = approvalValid(approvedBy, decisionRef);
          const expectedAccepted = expectedZone === M2_INTERVAL_ZONES.targetPass
            || (expectedZone === M2_INTERVAL_ZONES.upperEdge && approvalOk);
          const expectedFlag = expectedZone === M2_INTERVAL_ZONES.upperEdge && approvalOk;
          if (upperEdgePass !== null && upperEdgePass !== expectedFlag) {
            addError(errors, 'interval-ruling-claim-mismatch', `${metricPath}.upperEdgePass`, `${metricPath}.upperEdgePass=${upperEdgePass} 与实测区间/审批推导 ${expectedFlag} 不一致`);
          }
          if (accepted !== null && accepted !== expectedAccepted) {
            addError(errors, 'interval-ruling-claim-mismatch', `${metricPath}.accepted`, `${metricPath}.accepted=${accepted} 与实测区间/审批推导 ${expectedAccepted} 不一致`);
          }
          entries[metric] = {
            zone: zone !== null ? zone : expectedZone,
            upperEdgePass: upperEdgePass !== null ? upperEdgePass : expectedFlag,
            approvedBy,
            decisionRef,
          };
        } else if (zone !== null) {
          entries[metric] = { zone, upperEdgePass: upperEdgePass === true, approvedBy, decisionRef };
        }
      }
      if (rulingAccepted !== null && entries.frameMs && entries.wallToSettled) {
        const expectedAll = entries.frameMs.zone === M2_INTERVAL_ZONES.targetPass || entries.frameMs.upperEdgePass === true
          ? (entries.wallToSettled.zone === M2_INTERVAL_ZONES.targetPass || entries.wallToSettled.upperEdgePass === true)
          : false;
        if (rulingAccepted !== expectedAll) {
          addError(errors, 'interval-ruling-claim-mismatch', 'coldDeck.intervalRuling.accepted', `intervalRuling.accepted=${rulingAccepted} 与逐指标推导 ${expectedAll} 不一致`);
        }
        if (rulingProblems !== null) {
          if (rulingAccepted === true && rulingProblems.length > 0) {
            addError(errors, 'interval-ruling-claim-mismatch', 'coldDeck.intervalRuling.problems', 'intervalRuling.accepted=true 但 problems 非空');
          }
        }
      }
      if (entries.frameMs && entries.wallToSettled) {
        mappedRuling = { frameMs: pickRulingEntry(entries.frameMs), wallToSettled: pickRulingEntry(entries.wallToSettled) };
      }
    }
  }

  // outerMetaCheck from the arm report must exist and agree with the live outerMeta recompute.
  const omcField = ownField(raw, 'outerMetaCheck');
  if (!omcField.present || omcField.value === null) {
    addError(errors, 'cold-deck-outer-meta-missing', 'coldDeck.outerMetaCheck', 'coldDeck 臂报告缺少 outerMetaCheck（正式冷卡组臂必须消费干净窗 outerMeta 原始元数据）');
  } else if (!isPlainObject(omcField.value)) {
    addError(errors, 'invalid-type', 'coldDeck.outerMetaCheck', 'coldDeck.outerMetaCheck 必须为对象（M344 干净窗外框校验结果）');
  } else {
    const omc = omcField.value;
      checkKeys(omc, 'coldDeck.outerMetaCheck', ['structOk', 'windowValid', 'exclusiveWindow', 'failedChecks', 'checks', 'missingFields', 'snapshotFailures', 'problems'], errors);
      const structOk = checkBoolean(omc, 'structOk', 'coldDeck.outerMetaCheck.structOk', errors);
      const windowValid = checkBoolean(omc, 'windowValid', 'coldDeck.outerMetaCheck.windowValid', errors);
      const exclusiveWindow = checkBoolean(omc, 'exclusiveWindow', 'coldDeck.outerMetaCheck.exclusiveWindow', errors);
      const failedChecks = checkStringArray(ownField(omc, 'failedChecks').value, 'coldDeck.outerMetaCheck.failedChecks', errors);
      const missingFields = checkStringArray(ownField(omc, 'missingFields').value, 'coldDeck.outerMetaCheck.missingFields', errors);
      const snapshotFailures = checkStringArray(ownField(omc, 'snapshotFailures').value, 'coldDeck.outerMetaCheck.snapshotFailures', errors);
      const problems = checkStringArray(ownField(omc, 'problems').value, 'coldDeck.outerMetaCheck.problems', errors);
      if (ownField(omc, 'checks').present && !isPlainObject(omc.checks)) {
        addError(errors, 'invalid-type', 'coldDeck.outerMetaCheck.checks', 'coldDeck.outerMetaCheck.checks 必须为对象');
      }
      if (missingFields !== null && missingFields.length > 0) {
        addError(errors, 'cold-deck-outer-meta-invalid', 'coldDeck.outerMetaCheck.missingFields', `coldDeck.outerMetaCheck.missingFields 非空：${missingFields.join(', ')}`);
      }
      if (snapshotFailures !== null && snapshotFailures.length > 0) {
        addError(errors, 'cold-deck-outer-meta-invalid', 'coldDeck.outerMetaCheck.snapshotFailures', `coldDeck.outerMetaCheck.snapshotFailures 非空：${snapshotFailures.join(', ')}`);
      }
      if (outerMetaStatus) {
        if (windowValid !== null && windowValid !== outerMetaStatus.verifiedWindowValid) {
          addError(errors, 'cross-arm-window-mismatch', 'coldDeck.outerMetaCheck.windowValid', `coldDeck.outerMetaCheck.windowValid=${windowValid} 与 evaluateCleanWindow 现场复核 ${outerMetaStatus.verifiedWindowValid} 不一致（臂报告与所传 outerMeta 非同一窗口或被篡改）`);
        }
        if (exclusiveWindow !== null && exclusiveWindow !== outerMetaStatus.verifiedExclusiveWindow) {
          addError(errors, 'cross-arm-window-mismatch', 'coldDeck.outerMetaCheck.exclusiveWindow', `coldDeck.outerMetaCheck.exclusiveWindow=${exclusiveWindow} 与 evaluateCleanWindow 现场复核 ${outerMetaStatus.verifiedExclusiveWindow} 不一致`);
        }
        if (failedChecks !== null) {
          const a = failedChecks.slice().sort();
          const b = outerMetaStatus.failedChecks.slice().sort();
          if (canonicalStringify(a) !== canonicalStringify(b)) {
            addError(errors, 'cross-arm-window-mismatch', 'coldDeck.outerMetaCheck.failedChecks', `coldDeck.outerMetaCheck.failedChecks=${JSON.stringify(failedChecks)} 与现场复核 ${JSON.stringify(outerMetaStatus.failedChecks)} 不一致`);
          }
        }
      }
      if (structOk === false) {
        addError(errors, 'cold-deck-outer-meta-invalid', 'coldDeck.outerMetaCheck.structOk', 'coldDeck.outerMetaCheck.structOk=false（外框元数据结构不合法）');
      }
      if (problems !== null && problems.length > 0) {
        addError(errors, 'cold-deck-outer-meta-invalid', 'coldDeck.outerMetaCheck.problems', `coldDeck.outerMetaCheck.problems 非空：${problems.slice(0, 4).join('; ')}`);
      }
  }
  // Same-window binding: outerMeta sampleCounts['cold-deck'] must equal the kept sample count.
  if (outerMeta && isPlainObject(outerMeta) && keptSamples !== null) {
    const sampleCounts = ownField(outerMeta, 'sampleCounts');
    if (sampleCounts.present && isPlainObject(sampleCounts.value) && hasOwn(sampleCounts.value, 'cold-deck')) {
      const outerCold = sampleCounts.value['cold-deck'];
      if (isFiniteNumber(outerCold) && outerCold !== keptSamples) {
        addError(errors, 'cross-arm-window-mismatch', 'coldDeck.keptSamples', `coldDeck.keptSamples=${keptSamples} 与 outerMeta.sampleCounts['cold-deck']=${outerCold} 不一致（臂与该 outerMeta 非同一窗）`);
      }
    }
  }

  // Report-level pass claims must agree with the measured fields (no tampered gate flags).
  const okField = requireField(raw, 'ok', 'coldDeck.ok', errors);
  const acceptedField = requireField(raw, 'accepted', 'coldDeck.accepted', errors);
  const ok = okField && typeof okField.value === 'boolean' ? okField.value : null;
  if (okField && typeof okField.value !== 'boolean') addError(errors, 'invalid-type', 'coldDeck.ok', 'coldDeck.ok 必须为布尔值');
  const accepted = acceptedField && typeof acceptedField.value === 'boolean' ? acceptedField.value : null;
  if (acceptedField && typeof acceptedField.value !== 'boolean') addError(errors, 'invalid-type', 'coldDeck.accepted', 'coldDeck.accepted 必须为布尔值');
  const reportProblems = checkStringArray(ownField(raw, 'problems').value, 'coldDeck.problems', errors);
  const rulingAccepted = mappedRuling !== null
    && raw.intervalRuling && raw.intervalRuling.accepted === true;
  if (ok !== null && reportProblems !== null && ok !== (reportProblems.length === 0)) {
    addError(errors, 'cold-deck-claim-mismatch', 'coldDeck.ok', `coldDeck.ok=${ok} 与 problems 数量 ${reportProblems.length} 不一致（禁止篡改通过标记）`);
  }
  if (accepted !== null && ok !== null && rulingAccepted !== null) {
    const expectedAccepted = ok === true && rulingAccepted === true;
    if (accepted !== expectedAccepted) {
      addError(errors, 'cold-deck-claim-mismatch', 'coldDeck.accepted', `coldDeck.accepted=${accepted} 与 ok&&intervalRuling.accepted=${expectedAccepted} 不一致`);
    }
  }
  if (ownField(raw, 'generatedAt').present) {
    const ga = raw.generatedAt;
    if (ga !== null && (typeof ga !== 'string' || ga.length === 0 || Number.isNaN(Date.parse(ga)))) {
      addError(errors, 'invalid-value', 'coldDeck.generatedAt', `coldDeck.generatedAt 必须为 null 或可解析时间字符串（收到 ${describe(ga)}）`);
    }
  }

  if (errors.length > before) return null;
  if (!auditArm || !nativeArm || !mappedRuling) {
    addError(errors, 'cold-deck-invalid', 'coldDeck', 'coldDeck 臂报告缺少完整的 arms/intervalRuling 字段');
    return null;
  }
  const section = {
    frameMs: { median: auditArm.frameMs.median, p95: auditArm.frameMs.p95 },
    wallToSettled: { median: auditArm.wallToSettled.median, p95: auditArm.wallToSettled.p95 },
    syncMs: auditArm.syncMs.median,
    rowT: auditArm.rowT.median,
    nativeDist: {
      frameMs: { median: nativeArm.frameMs.median, p95: nativeArm.frameMs.p95 },
      wallToSettled: { median: nativeArm.wallToSettled.median, p95: nativeArm.wallToSettled.p95 },
      syncMs: nativeArm.syncMs.median,
      rowT: nativeArm.rowT.median,
    },
  };
  return { section, intervalRuling: mappedRuling };
}

// ---------------------------------------------------------------------------
// circuitDrill (M340/M352 `circuit-drill/1` section or flat M339 node)
// ---------------------------------------------------------------------------

function isCircuitSection(raw) {
  if (!isPlainObject(raw)) return false;
  return hasOwn(raw, 'schemaVersion') || hasOwn(raw, 'summary') || hasOwn(raw, 'windowDrill')
    || hasOwn(raw, 'checks') || hasOwn(raw, 'browser') || hasOwn(raw, 'fieldNotes');
}

function validateFlatCircuitDrill(raw, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'circuitDrill', `circuitDrill 必须为对象（收到 ${describe(raw)}）`);
    return null;
  }
  checkKeys(raw, 'circuitDrill', [
    'windowMs', 'pinThreshold', 'l3FallbackCount', 'pinnedToL3', 'pinnedAtFallback',
    'irAttemptsWhilePinned', 'offscreenUnpinVerified', 'pinnedAfterOffscreen', 'probeComplexity',
  ], errors);
  const rules = M2_FORMAL_CIRCUIT_RULES;
  const windowMs = checkNonNegInteger(raw, 'windowMs', 'circuitDrill.windowMs', errors);
  if (windowMs !== null && windowMs !== rules.windowMs) {
    addError(errors, 'invalid-value', 'circuitDrill.windowMs', `circuitDrill.windowMs 必须等于 ${rules.windowMs}（收到 ${windowMs}）`);
  }
  const pinThreshold = checkNonNegInteger(raw, 'pinThreshold', 'circuitDrill.pinThreshold', errors);
  if (pinThreshold !== null && pinThreshold !== rules.pinThreshold) {
    addError(errors, 'invalid-value', 'circuitDrill.pinThreshold', `circuitDrill.pinThreshold 必须等于 ${rules.pinThreshold}（收到 ${pinThreshold}）`);
  }
  const l3FallbackCount = checkNonNegInteger(raw, 'l3FallbackCount', 'circuitDrill.l3FallbackCount', errors);
  const pinnedToL3 = checkBoolean(raw, 'pinnedToL3', 'circuitDrill.pinnedToL3', errors);
  const pinnedAtFallback = checkNonNegInteger(raw, 'pinnedAtFallback', 'circuitDrill.pinnedAtFallback', errors);
  const irAttemptsWhilePinned = checkNonNegInteger(raw, 'irAttemptsWhilePinned', 'circuitDrill.irAttemptsWhilePinned', errors);
  const offscreenUnpinVerified = checkBoolean(raw, 'offscreenUnpinVerified', 'circuitDrill.offscreenUnpinVerified', errors);
  const pinnedAfterOffscreen = checkBoolean(raw, 'pinnedAfterOffscreen', 'circuitDrill.pinnedAfterOffscreen', errors);
  const probeField = requireField(raw, 'probeComplexity', 'circuitDrill.probeComplexity', errors);
  let probeComplexity = null;
  if (probeField) {
    if (!isPlainObject(probeField.value)) {
      addError(errors, 'invalid-type', 'circuitDrill.probeComplexity', 'circuitDrill.probeComplexity 必须为对象');
    } else {
      const probe = probeField.value;
      checkKeys(probe, 'circuitDrill.probeComplexity', ['complexity', 'wholeTreeSignaturePerFrame', 'changedSlotsCounts', 'probeIterations'], errors);
      const complexity = checkNonEmptyString(probe, 'complexity', 'circuitDrill.probeComplexity.complexity', errors);
      if (complexity !== null && complexity !== rules.complexityLabel) {
        addError(errors, 'invalid-value', 'circuitDrill.probeComplexity.complexity', `complexity 必须等于 ${JSON.stringify(rules.complexityLabel)}（收到 ${JSON.stringify(complexity)}）`);
      }
      const wholeTree = checkBoolean(probe, 'wholeTreeSignaturePerFrame', 'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame', errors);
      if (wholeTree === true) {
        addError(errors, 'invalid-value', 'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame', 'wholeTreeSignaturePerFrame 必须为 false（严禁每帧拼全树签名）');
      }
      const counts = (() => {
        const f = requireField(probe, 'changedSlotsCounts', 'circuitDrill.probeComplexity.changedSlotsCounts', errors);
        if (!f) return null;
        if (!Array.isArray(f.value)) {
          addError(errors, 'invalid-type', 'circuitDrill.probeComplexity.changedSlotsCounts', 'changedSlotsCounts 必须为非负整数数组');
          return null;
        }
        if (f.value.length < rules.minProbePoints) {
          addError(errors, 'invalid-value', 'circuitDrill.probeComplexity.changedSlotsCounts', `changedSlotsCounts 至少需要 ${rules.minProbePoints} 个测点（收到 ${f.value.length}）`);
        }
        const out = [];
        for (let i = 0; i < f.value.length; i += 1) {
          const v = f.value[i];
          const p = `circuitDrill.probeComplexity.changedSlotsCounts[${i}]`;
          if (!isNonNegativeSafeInteger(v)) {
            addError(errors, 'invalid-value', p, `${p} 必须为非负整数（收到 ${describe(v)}）`);
            continue;
          }
          if (i === 0 && v !== 0) addError(errors, 'invalid-value', p, `changedSlotsCounts[0] 必须为 0（静止测点），收到 ${v}`);
          if (i > 0 && isNonNegativeSafeInteger(f.value[i - 1]) && v <= f.value[i - 1]) {
            addError(errors, 'invalid-order', p, `changedSlotsCounts 必须严格递增（${f.value[i - 1]} -> ${v}）`);
          }
          out.push(v);
        }
        return out;
      })();
      const iterations = (() => {
        const f = requireField(probe, 'probeIterations', 'circuitDrill.probeComplexity.probeIterations', errors);
        if (!f) return null;
        if (!Array.isArray(f.value)) {
          addError(errors, 'invalid-type', 'circuitDrill.probeComplexity.probeIterations', 'probeIterations 必须为非负整数数组');
          return null;
        }
        if (counts !== null && f.value.length !== counts.length) {
          addError(errors, 'invalid-value', 'circuitDrill.probeComplexity.probeIterations', `probeIterations 长度 ${f.value.length} 必须与 changedSlotsCounts 长度 ${counts.length} 一致`);
        }
        const out = [];
        for (let i = 0; i < f.value.length; i += 1) {
          const v = f.value[i];
          const p = `circuitDrill.probeComplexity.probeIterations[${i}]`;
          if (!isNonNegativeSafeInteger(v)) addError(errors, 'invalid-value', p, `${p} 必须为非负整数（收到 ${describe(v)}）`);
          else out.push(v);
        }
        return out;
      })();
      probeComplexity = { complexity, wholeTreeSignaturePerFrame: wholeTree, changedSlotsCounts: counts, probeIterations: iterations };
    }
  }
  if (errors.length > before) return null;
  return {
    windowMs,
    pinThreshold,
    l3FallbackCount,
    pinnedToL3,
    pinnedAtFallback,
    irAttemptsWhilePinned,
    offscreenUnpinVerified,
    pinnedAfterOffscreen,
    probeComplexity,
  };
}

function validateCircuitDrillInput(raw, envInfo, errors) {
  const before = errors.length;
  if (!isPlainObject(raw)) {
    addError(errors, 'invalid-type', 'circuitDrill', `circuitDrill 必须为对象（收到 ${describe(raw)}）`);
    return null;
  }
  if (!isCircuitSection(raw)) return validateFlatCircuitDrill(raw, errors);
  checkKeys(raw, 'circuitDrill', ['schemaVersion', 'summary', 'config', 'drill', 'metrics', 'probe', 'windowDrill', 'browser', 'checks', 'fieldNotes'], errors);
  const svField = ownField(raw, 'schemaVersion');
  if (!svField.present || svField.value !== M2_CIRCUIT_DRILL_SOURCE_SCHEMA_VERSION) {
    addError(errors, 'circuit-drill-schema-unsupported', 'circuitDrill.schemaVersion', `circuitDrill.schemaVersion 必须为 ${JSON.stringify(M2_CIRCUIT_DRILL_SOURCE_SCHEMA_VERSION)}（收到 ${describe(svField.value)}）`);
    return null;
  }
  // Arm browser environment (M352) must not conflict with the formal environment.
  const browserField = ownField(raw, 'browser');
  if (browserField.present && isPlainObject(browserField.value)) {
    const browser = browserField.value;
    if (ownField(browser, 'environment').present) {
      checkArmEnvironment(browser.environment, 'circuitDrill.browser.environment', envInfo, errors);
    }
    const rawField = ownField(browser, 'raw');
    if (rawField.present && isPlainObject(rawField.value) && ownField(rawField.value, 'environment').present) {
      checkArmEnvironment(rawField.value.environment, 'circuitDrill.browser.raw.environment', envInfo, errors);
    }
  }
  let adapted = null;
  try {
    adapted = toM2FormalCircuitSection(raw);
  } catch (error) {
    addError(errors, 'circuit-drill-not-green', 'circuitDrill', `toM2FormalCircuitSection 异常：${describe(error && error.message ? error.message : String(error))}`);
    return null;
  }
  if (adapted === null) {
    addError(errors, 'circuit-drill-not-green', 'circuitDrill', 'circuit-drill/1 段未全绿、探针被跳过、浏览器臂状态非法或内部自相矛盾，拒绝映射为 M2 正式门 circuitDrill（缺失/未通过绝不造 0 或判绿）');
    return null;
  }
  const rules = M2_FORMAL_CIRCUIT_RULES;
  if (adapted.pinnedToL3 !== true) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.pinnedToL3', 'circuit-drill/1 summary 自报全绿但 pinnedToL3 非 true');
  if (adapted.pinnedAtFallback !== rules.pinAtFallbackOrdinal) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.pinnedAtFallback', `circuit-drill/1 钉住序号 ${describe(adapted.pinnedAtFallback)} 必须等于 ${rules.pinAtFallbackOrdinal}`);
  if (adapted.l3FallbackCount < rules.minL3Fallbacks) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.l3FallbackCount', `circuit-drill/1 l3FallbackCount=${adapted.l3FallbackCount} 小于 ${rules.minL3Fallbacks}`);
  if (adapted.irAttemptsWhilePinned !== 0) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.irAttemptsWhilePinned', `circuit-drill/1 自报 checks 全绿但 irAttemptsWhilePinned=${adapted.irAttemptsWhilePinned} 非 0`);
  if (adapted.offscreenUnpinVerified !== true) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.offscreenUnpinVerified', 'circuit-drill/1 自报 checks 全绿但 offscreenUnpinVerified 非 true');
  if (adapted.pinnedAfterOffscreen !== false) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.pinnedAfterOffscreen', 'circuit-drill/1 自报 checks 全绿但 pinnedAfterOffscreen 非 false');
  if (adapted.windowMs !== rules.windowMs || adapted.pinThreshold !== rules.pinThreshold) {
    addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.windowMs', `circuit-drill/1 config windowMs/pinThreshold=${adapted.windowMs}/${adapted.pinThreshold} 必须为 ${rules.windowMs}/${rules.pinThreshold}`);
  }
  const probe = adapted.probeComplexity;
  if (!probe || probe.complexity !== rules.complexityLabel || probe.wholeTreeSignaturePerFrame !== false) {
    addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.probeComplexity', 'circuit-drill/1 探测复杂度标签/全树签名标记与正式门要求不一致');
  } else {
    if (probe.changedSlotsCounts.length < rules.minProbePoints) {
      addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.probeComplexity.changedSlotsCounts', `探测测点数 ${probe.changedSlotsCounts.length} 少于 ${rules.minProbePoints}`);
    }
    if (probe.changedSlotsCounts[0] !== 0) addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.probeComplexity.changedSlotsCounts', 'changedSlotsCounts 首测点必须为 0');
    for (let i = 0; i < probe.changedSlotsCounts.length; i += 1) {
      if (probe.probeIterations[i] !== probe.changedSlotsCounts[i]) {
        addError(errors, 'circuit-drill-inconsistent', `circuitDrill.probeComplexity.probeIterations[${i}]`, `自报 checks 全绿但测点 ${probe.changedSlotsCounts[i]} 的 stride 访问次数为 ${probe.probeIterations[i]}（不一致）`);
        break;
      }
      if (i > 0 && probe.changedSlotsCounts[i] <= probe.changedSlotsCounts[i - 1]) {
        addError(errors, 'circuit-drill-inconsistent', `circuitDrill.probeComplexity.changedSlotsCounts[${i}]`, 'changedSlotsCounts 必须严格递增');
        break;
      }
    }
  }
  // Raw drill events must support the reported pin ordinal (tampered checks cannot hide a red drill).
  const drillField = ownField(raw, 'drill');
  if (drillField.present && isPlainObject(drillField.value)) {
    const events = ownField(drillField.value, 'forcedL3Events');
    if (!events.present || !Array.isArray(events.value) || events.value.length < rules.minL3Fallbacks) {
      addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.drill.forcedL3Events', `forcedL3Events 至少需要 ${rules.minL3Fallbacks} 条负例事件`);
    } else {
      let openedCount = 0;
      for (let i = 0; i < events.value.length; i += 1) {
        const ev = events.value[i];
        const p = `circuitDrill.drill.forcedL3Events[${i}]`;
        if (!isPlainObject(ev)) { addError(errors, 'circuit-drill-inconsistent', p, 'forcedL3Events 项必须为对象'); break; }
        const pinned = ownField(ev, 'pinnedL3');
        const opened = ownField(ev, 'circuitOpened');
        const shouldPin = i >= rules.pinAtFallbackOrdinal - 1;
        if (pinned.present && typeof pinned.value === 'boolean' && pinned.value !== shouldPin) {
          addError(errors, 'circuit-drill-inconsistent', `${p}.pinnedL3`, `第 ${i + 1} 条事件 pinnedL3=${pinned.value} 与第 ${rules.pinAtFallbackOrdinal} 条起钉住矛盾`);
          break;
        }
        if (opened.present && opened.value === true) {
          openedCount += 1;
          if (i !== rules.pinAtFallbackOrdinal - 1) {
            addError(errors, 'circuit-drill-inconsistent', `${p}.circuitOpened`, `circuitOpened 只允许出现在第 ${rules.pinAtFallbackOrdinal} 条事件`);
            break;
          }
        }
      }
      if (errors.length === before && openedCount !== 1) {
        addError(errors, 'circuit-drill-inconsistent', 'circuitDrill.drill.forcedL3Events', `circuitOpened 应恰好发生 1 次，实际 ${openedCount} 次`);
      }
    }
  }
  if (errors.length > before) return null;
  return {
    windowMs: adapted.windowMs,
    pinThreshold: adapted.pinThreshold,
    l3FallbackCount: adapted.l3FallbackCount,
    pinnedToL3: adapted.pinnedToL3,
    pinnedAtFallback: adapted.pinnedAtFallback,
    irAttemptsWhilePinned: adapted.irAttemptsWhilePinned,
    offscreenUnpinVerified: adapted.offscreenUnpinVerified,
    pinnedAfterOffscreen: adapted.pinnedAfterOffscreen,
    probeComplexity: {
      complexity: adapted.probeComplexity.complexity,
      wholeTreeSignaturePerFrame: adapted.probeComplexity.wholeTreeSignaturePerFrame,
      changedSlotsCounts: adapted.probeComplexity.changedSlotsCounts.slice(),
      probeIterations: adapted.probeComplexity.probeIterations.slice(),
    },
  };
}

// ---------------------------------------------------------------------------
// Main assembler
// ---------------------------------------------------------------------------

function readOptionGeneratedAt(options) {
  if (!isPlainObject(options) || !hasOwn(options, 'generatedAt')) return undefined;
  try {
    return options.generatedAt;
  } catch {
    return undefined;
  }
}

/**
 * Assemble an audit-m2-measurement-bundle/1 from the single clean-window arm outputs.
 * Pure, fail-closed, deep-frozen independent output; inputs are never mutated.
 * @param {object} input
 * @param {{ generatedAt?: string }} [options]
 * @returns {{ ok: boolean, schemaVersion: string, bundleSchemaVersion: string,
 *   bundle: object | null, outerMeta: object | null,
 *   errors: Array<{ source: string, code: string, path: string, message: string }>,
 *   warnings: string[] }}
 */
export function assembleM2FormalMeasurementBundle(input, options = {}) {
  const errors = [];
  const warnings = [];
  const fail = () => deepFreeze({
    ok: false,
    schemaVersion: M2_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
    bundleSchemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundle: null,
    outerMeta: null,
    errors,
    warnings,
  });

  if (input === undefined) {
    addError(errors, 'missing-input', '$', '缺少必需输入 input（M2 正式测量 bundle 装配输入）');
    return fail();
  }
  const cloneErrors = [];
  const cloned = cloneStrictJson(input, '', cloneErrors);
  if (cloneErrors.length > 0) {
    errors.push(...cloneErrors);
    return fail();
  }
  if (!isPlainObject(cloned)) {
    addError(errors, 'invalid-type', '$', `装配输入必须为普通对象（收到 ${describe(cloned)}）`);
    return fail();
  }

  for (const key of Object.keys(cloned)) {
    if (FORBIDDEN_SELF_ATTESTATION_KEYS.includes(key)) {
      addError(errors, 'forbidden-self-attestation-field', key, `输入禁止携带裁决自报字段 ${key}（结论只能由 M339 evaluator 现场裁决）`);
      continue;
    }
    if (FORBIDDEN_EXEMPTION_KEYS.includes(key)) {
      addError(errors, 'forbidden-exemption-field', key, `输入禁止携带豁免声明字段 ${key}`);
      continue;
    }
    if (hasOwn(ROOT_SNAKE_ALIASES, key)) {
      addError(errors, 'snake-case-alias', key, `输入根字段只接受 canonical camelCase ${ROOT_SNAKE_ALIASES[key]}，拒绝 snake_case 别名 ${key}`);
      continue;
    }
    if (!M2_ASSEMBLY_ROOT_KEYS.includes(key)) {
      if (key.includes('_')) {
        addError(errors, 'snake-case-alias', key, `输入根字段 ${key} 为 snake_case/下划线键名；只接受 canonical camelCase 字段`);
      } else {
        addError(errors, 'unexpected-field', key, `未知输入字段 ${key}（只接受 ${M2_ASSEMBLY_ROOT_KEYS.join(', ')}）`);
      }
    }
  }

  let generatedAt = null;
  const inputGeneratedAt = ownField(cloned, 'generatedAt');
  const optionGeneratedAt = readOptionGeneratedAt(options);
  if (inputGeneratedAt.present) generatedAt = inputGeneratedAt.value;
  else if (optionGeneratedAt !== undefined) generatedAt = optionGeneratedAt;
  else generatedAt = new Date().toISOString();
  if (typeof generatedAt !== 'string' || generatedAt.trim().length === 0 || Number.isNaN(Date.parse(generatedAt))) {
    addError(errors, 'invalid-generated-at', 'generatedAt', `generatedAt 必须为可解析时间字符串（收到 ${describe(generatedAt)}）`);
  }

  for (const key of M2_ASSEMBLY_REQUIRED_ROOT_KEYS) {
    if (!hasOwn(cloned, key)) {
      addError(errors, 'missing-input', key, `缺少必需输入 ${key}（M2 正式测量 bundle 装配输入）`);
    }
  }

  let outerMetaStatus = null;
  if (hasOwn(cloned, 'outerMeta')) {
    outerMetaStatus = validateOuterMetaInput(cloned.outerMeta, errors, warnings);
  }

  let envInfo = null;
  if (hasOwn(cloned, 'environment')) {
    envInfo = validateEnvironment(cloned.environment, errors);
  }

  let evidenceLayers = null;
  if (hasOwn(cloned, 'evidenceLayers')) {
    evidenceLayers = validateEvidenceLayers(cloned.evidenceLayers, errors);
  }

  let disclosureOut = null;
  let disclosureTier = undefined;
  if (hasOwn(cloned, 'disclosure')) {
    const d = validateDisclosure(cloned.disclosure, errors);
    if (d) {
      disclosureOut = d.disclosure;
      disclosureTier = d.tierCounts;
    }
  }
  let tierCounts = null;
  const rootTierField = ownField(cloned, 'tierCounts');
  if (rootTierField.present) {
    tierCounts = validateTierCounts(rootTierField.value, 'tierCounts', errors);
  }
  if (disclosureTier !== undefined && disclosureTier !== null) {
    if (tierCounts !== null) {
      if (canonicalStringify(disclosureTier) !== canonicalStringify(tierCounts)) {
        addError(errors, 'conflict', 'tierCounts', 'tierCounts 同时由顶层与 disclosure.tierCounts 提供且内容不一致（拒绝矛盾输入）');
      }
    } else {
      tierCounts = disclosureTier;
    }
  }

  let pageErrorsInfo = null;
  if (hasOwn(cloned, 'pageErrors')) {
    pageErrorsInfo = validatePageErrors(cloned.pageErrors, errors);
  }

  let p0Out = null;
  if (hasOwn(cloned, 'p0')) {
    p0Out = validateP0Input(cloned.p0, { envInfo, pageErrorsInfo }, errors);
  }
  if (p0Out && pageErrorsInfo) {
    for (const g of p0Out.games) {
      if (!pageErrorsInfo.gameSet.has(g)) {
        addError(errors, 'cross-arm-game-set-mismatch', 'p0.games', `p0.games 含游戏 ${g}，但 pageErrors 九款巡检未覆盖该游戏（跨臂游戏集不一致）`);
      }
    }
  }

  let circuitDrillOut = null;
  if (hasOwn(cloned, 'circuitDrill')) {
    circuitDrillOut = validateCircuitDrillInput(cloned.circuitDrill, envInfo, errors);
  }

  let coldDeckOut = null;
  let armIntervalRuling = null;
  let coldDeckHadArmRuling = false;
  if (hasOwn(cloned, 'coldDeck')) {
    if (isColdDeckArmReport(cloned.coldDeck)) {
      coldDeckHadArmRuling = true;
      const result = validateColdDeckArmReport(cloned.coldDeck, outerMetaStatus, cloned.outerMeta, errors);
      if (result) {
        coldDeckOut = result.section;
        armIntervalRuling = result.intervalRuling;
      }
    } else {
      coldDeckOut = validateColdDeckSection(cloned.coldDeck, errors);
    }
  }

  let declaredRuling = null;
  const rootRulingField = ownField(cloned, 'intervalRuling');
  if (rootRulingField.present) {
    if (coldDeckHadArmRuling) {
      addError(errors, 'duplicate-input', 'intervalRuling', 'coldDeck 臂报告已携带 intervalRuling，不得再在顶层重复提供（拒绝重复/矛盾来源）');
    } else if (coldDeckOut) {
      declaredRuling = validateDeclaredIntervalRuling(rootRulingField.value, coldDeckOut, errors);
    }
  }
  const intervalRulingOut = armIntervalRuling || declaredRuling || null;

  if (errors.length > 0) return fail();

  const bundle = {
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    kind: M2_MEASUREMENT_BUNDLE_KIND,
    generatedAt,
    coldDeck: coldDeckOut,
    p0: p0Out,
    pageErrors: pageErrorsInfo.section,
    circuitDrill: circuitDrillOut,
    env: cloned.environment,
    evidenceLayers,
    disclosure: disclosureOut,
  };
  if (tierCounts !== null) bundle.tierCounts = tierCounts;
  if (intervalRulingOut !== null) bundle.intervalRuling = intervalRulingOut;

  // 1) Producer bookkeeping normalization must accept the assembled bundle.
  let normalized = null;
  try {
    normalized = normalizeM2MeasurementBundle(bundle);
  } catch (error) {
    addError(errors, 'bundle-normalization-failed', '$', `normalizeM2MeasurementBundle 抛错：${describe(error && error.message ? error.message : String(error))}`);
  }
  if (normalized && normalized.ok !== true) {
    const normErrors = Array.isArray(normalized.errors) ? normalized.errors : [];
    if (normErrors.length === 0) {
      addError(errors, 'bundle-normalization-failed', '$', 'normalizeM2MeasurementBundle 未通过（无具体错误）');
    } else {
      for (const e of normErrors) {
        const code = e && typeof e.code === 'string' && e.code.length > 0 ? `normalizer:${e.code}` : 'bundle-normalization-failed';
        const path = e && typeof e.path === 'string' && e.path.length > 0 ? e.path : '$';
        const message = e && typeof e.message === 'string' ? `bundle 归一化校验失败：${e.message}` : 'bundle 归一化校验失败';
        addError(errors, code, path, message);
      }
    }
  }

  // 2) Candidate formal report schema validation (structural shape only; no window
  //    recomputation and no gate adjudication — the producer/evaluator own those).
  if (errors.length === 0) {
    const candidateRuling = intervalRulingOut !== null ? intervalRulingOut : deriveIntervalRuling(coldDeckOut);
    if (candidateRuling === null) {
      addError(errors, 'schema-validation-error', 'coldDeck', '无法从 coldDeck 推导 intervalRuling 以做 schema 校验');
    } else {
      const reportDisclosure = tierCounts !== null
        ? { ...disclosureOut, tierCounts }
        : disclosureOut;
      const candidateReport = {
        schemaVersion: M2_FORMAL_SCHEMA_VERSION,
        kind: M2_FORMAL_REPORT_KIND,
        milestone: M2_FORMAL_MILESTONE,
        generatedAt,
        windowValid: true,
        exclusiveWindow: true,
        outerMeta: cloned.outerMeta,
        coldDeck: bundle.coldDeck,
        p0: bundle.p0,
        pageErrors: bundle.pageErrors,
        circuitDrill: bundle.circuitDrill,
        env: bundle.env,
        evidenceLayers: bundle.evidenceLayers,
        intervalRuling: candidateRuling,
        disclosure: reportDisclosure,
      };
      let schemaResult = null;
      try {
        schemaResult = validateM2ReportSchema(candidateReport);
      } catch (error) {
        addError(errors, 'schema-validation-error', '$', `validateM2ReportSchema 抛错：${describe(error && error.message ? error.message : String(error))}`);
      }
      if (schemaResult && schemaResult.ok !== true && Array.isArray(schemaResult.errors)) {
        for (const e of schemaResult.errors) {
          const code = e && typeof e.code === 'string' && e.code.length > 0 ? e.code : 'schema-error';
          const path = e && typeof e.path === 'string' && e.path.length > 0 ? e.path : '$';
          const message = e && typeof e.message === 'string' ? `schema 校验失败：${e.message}` : 'schema 校验失败';
          addError(errors, code, path, message);
        }
      }
    }
  }

  if (errors.length > 0) return fail();

  return deepFreeze({
    ok: true,
    schemaVersion: M2_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
    bundleSchemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    bundle: deepFreeze(bundle),
    outerMeta: deepFreeze(cloned.outerMeta),
    errors,
    warnings,
  });
}

export const M2_BUNDLE_ASSEMBLY = Object.freeze({
  schemaVersion: M2_BUNDLE_ASSEMBLY_SCHEMA_VERSION,
  kind: M2_BUNDLE_ASSEMBLY_KIND,
  bundleSchemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  bundleKind: M2_MEASUREMENT_BUNDLE_KIND,
  sectionNames: M2_ASSEMBLY_SECTION_NAMES,
  companionInputNames: M2_ASSEMBLY_COMPANION_INPUT_NAMES,
  rootInputKeys: M2_ASSEMBLY_ROOT_KEYS,
  requiredRootKeys: M2_ASSEMBLY_REQUIRED_ROOT_KEYS,
  coldDeckArmSchemaVersion: M2_COLD_DECK_ARM_SCHEMA_VERSION,
  p0ArmSchemaVersion: M2_OPTIN_P0_SCHEMA_VERSION,
  circuitDrillSourceSchemaVersion: M2_CIRCUIT_DRILL_SOURCE_SCHEMA_VERSION,
  coldDeckMinSamplesPerArm: M2_COLD_DECK_MIN_SAMPLES_PER_ARM,
  coldDeckNativeMinSamples: M2_COLD_DECK_NATIVE_MIN_SAMPLES,
});
